import { describe, expect, it } from 'vitest';
import { defaultBudgetFromEnv } from './calls.ts';

describe('the default monthly AI budget of a new organization', () => {
  it('is 50 USD unless MEZQ_DEFAULT_ORG_AI_BUDGET_USD sets another amount', () => {
    expect(defaultBudgetFromEnv({})).toBe(50_000_000);
    expect(defaultBudgetFromEnv({ MEZQ_DEFAULT_ORG_AI_BUDGET_USD: '49.5' })).toBe(49_500_000);
    expect(defaultBudgetFromEnv({ MEZQ_DEFAULT_ORG_AI_BUDGET_USD: '0' })).toBe(0);
  });

  it('stops the server on anything that is not an amount in USD', () => {
    for (const value of ['', '50 USD', '-1', '1e3', '12.345', '50,00', '1000000']) {
      expect(() => defaultBudgetFromEnv({ MEZQ_DEFAULT_ORG_AI_BUDGET_USD: value }), value).toThrow('MEZQ_DEFAULT_ORG_AI_BUDGET_USD');
    }
  });
});