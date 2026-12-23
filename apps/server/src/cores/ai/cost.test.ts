import { describe, expect, it } from 'vitest';
import { maxReservationMicroUsd, microUsdFromUsd, monthStart, worstCaseMicroUsd } from './cost.ts';
import { AiError } from './errors.ts';
import { PROFILES } from './profiles.ts';

describe('AI money in whole micro-USD (AI-D4)', () => {
  it.each([
    [0.000123, 123],
    [0.0001, 100],
    // Binary noise is not a fraction of a micro-USD...
    [0.000187, 187],
    // ...but a real fraction is rounded up, so the budget never undercounts.
    [0.00000016, 1],
    [0, 0],
    [1.5, 1_500_000],
  ])('reads usage.cost %d USD as %d micro-USD', (usd, micro) => {
    expect(microUsdFromUsd(usd)).toBe(micro);
  });

  it.each([[undefined], [null], ['0.1'], [-0.01], [Number.NaN], [Number.POSITIVE_INFINITY]])('has no figure for %s', (value) => {
    expect(microUsdFromUsd(value)).toBeNull();
  });

  it('reserves every byte of an embeddings body as a prompt token at the maximum price, rounded up', () => {
    // (1000 bytes + 2 items × 16) tokens × 100 000 micro-USD per million = 103.2 → 104.
    expect(worstCaseMicroUsd(PROFILES['embedding-titan-v2-1024'], 1000, 2)).toBe(104);
  });

  it('adds max_tokens of answer at the completion price for a generation', () => {
    // (500 + 16) × 2 200 000 / 1e6 = 1135.2, plus 16 384 × 11 000 000 / 1e6 = 180 224: 181 359.2 → 181 360.
    expect(worstCaseMicroUsd(PROFILES['completion-sonnet-5-5-medium'], 500, 1)).toBe(181_360);
  });

  it('gives the reservation of a request before asking, by profile id: an evaluation at the hard ceiling', () => {
    // (720 000 + 2 × 16) × 2.2 = 1 584 070.4, plus 180 224 of reasoning and answer: 1 764 294.4 → 1 764 295 (about 1.76 USD).
    expect(maxReservationMicroUsd('completion-sonnet-5-5-medium', 720_000, 2)).toBe(1_764_295);
    expect(maxReservationMicroUsd('completion-sonnet-5-5-medium', 720_000, 2)).toBe(worstCaseMicroUsd(PROFILES['completion-sonnet-5-5-medium'], 720_000, 2));
    expect(maxReservationMicroUsd('embedding-titan-v2-1024', 1000, 2)).toBe(104);
  });

  it('refuses, as an invalid request, a request too large to price exactly', () => {
    expect(() => worstCaseMicroUsd(PROFILES['completion-sonnet-5-5-medium'], Number.MAX_SAFE_INTEGER, 1)).toThrow(AiError);
  });

  it('counts the budget by UTC calendar month', () => {
    expect(monthStart(new Date('2026-12-31T23:59:59.999Z')).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(monthStart(new Date('2027-01-01T00:00:00.000Z')).toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});