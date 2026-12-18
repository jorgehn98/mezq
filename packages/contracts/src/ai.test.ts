import { describe, expect, it } from 'vitest';
import { budgetChangeRequest, microUsdOf } from './ai.ts';

describe('amounts in USD', () => {
  it('become whole micro-USD from their digits, without float rounding', () => {
    expect(microUsdOf('0.29')).toBe(290_000);
    expect(microUsdOf('1.1')).toBe(1_100_000);
    expect(microUsdOf('999999.99')).toBe(999_999_990_000);
    expect(microUsdOf(' 50 ')).toBe(50_000_000);
  });

  it('carry at most two decimals and a reason when the operator changes a budget', () => {
    expect(budgetChangeRequest.safeParse({ monthlyLimitUsd: '75.50', reason: 'Piloto' }).success).toBe(true);
    for (const monthlyLimitUsd of ['75.505', '-5', '1e2', '007', '']) {
      expect(budgetChangeRequest.safeParse({ monthlyLimitUsd, reason: 'Piloto' }).success, monthlyLimitUsd).toBe(false);
    }
    expect(budgetChangeRequest.safeParse({ monthlyLimitUsd: '10' }).success).toBe(false);
  });
});