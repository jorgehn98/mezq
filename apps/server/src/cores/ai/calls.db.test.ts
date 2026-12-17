import { randomUUID } from 'node:crypto';
import type { Transaction } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { streamEvents } from '../audit/testing.ts';
import type { DB as AiDB } from '../../kernel/db/types/ai.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withTenant, withUser } from '../../kernel/tenant.ts';
import { reserve, setMonthlyBudget } from './calls.ts';
import { AiError } from './errors.ts';
import { PROFILES } from './profiles.ts';
import { aiPools, budget, fakeAi } from './testing/db.ts';

// ai.calls and ai.budgets straight on Postgres: row level security, the budget command and the
// profile registry (AI-D1, AI-D4, AI-D6).

const pools = aiPools();
const app = schemaDb<AiDB>(pools.app, 'ai');
afterAll(() => pools.end());

const actor = { userId: randomUUID(), name: 'Ana Admin', email: 'ana@example.test', role: 'org_admin' };

describe('AI row level security (AI-D6)', () => {
  it("shows an organization only its own calls and budget, and the platform's only outside any organization", async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    for (const id of [a, b, null]) await budget(pools.owner, id, 10_000_000);
    const { ai } = fakeAi(pools.app);
    const inA = (await ai.embed({ organizationId: a, profile: 'embedding-titan-v2-1024', purpose: 'query', texts: ['a'], consumer: 'test.rls' })).callId;
    const inPlatform = (await ai.embed({ organizationId: null, profile: 'embedding-titan-v2-1024', purpose: 'query', texts: ['p'], consumer: 'test.rls' })).callId;

    const seen = (trx: Transaction<AiDB>) =>
      Promise.all([
        trx.selectFrom('calls').select('id').where('id', 'in', [inA, inPlatform]).execute(),
        trx.selectFrom('budgets').select('scope').where('scope', 'in', [a, b, 'platform']).execute(),
      ]).then(([calls, budgets]) => ({ calls: calls.map((r) => r.id).sort(), budgets: budgets.map((r) => r.scope).sort() }));

    expect(await withTenant(app, a, null, seen)).toEqual({ calls: [inA], budgets: [a] });
    expect(await withTenant(app, b, null, seen)).toEqual({ calls: [], budgets: [b] });
    expect(await withUser(app, actor.userId, seen)).toEqual({ calls: [inPlatform], budgets: ['platform'] });
  });

  it('refuses writing a row of another organization from a scope', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    const write = withTenant(app, a, null, (trx) => trx.insertInto('budgets').values({ organization_id: b, monthly_limit_micro_usd: 1 }).execute());
    await expect(write).rejects.toMatchObject({ code: '42501' });
  });
});

describe('setMonthlyBudget', () => {
  it("sets the organization's limit and records the change in its audit stream, in the caller's transaction", async () => {
    const id = randomUUID();
    await withTenant(app, id, actor.userId, (trx) => setMonthlyBudget(trx, { organizationId: id, monthlyLimitMicroUsd: 5_000_000, actor }));
    await withTenant(app, id, actor.userId, (trx) =>
      setMonthlyBudget(trx, { organizationId: id, monthlyLimitMicroUsd: 2_000_000, actor, reason: 'Ajuste del piloto' }),
    );

    const { rows } = await pools.owner.query<{ limit: string }>('select monthly_limit_micro_usd as limit from ai.budgets where scope = $1', [id]);
    expect(rows).toEqual([{ limit: '2000000' }]);
    const events = await streamEvents(id);
    expect(events.map((e) => [e.action, e.object_type, e.object_id, e.old_values, e.new_values, e.reason])).toEqual([
      ['ai.budget.changed', 'ai_budget', id, { monthly_limit_micro_usd: null }, { monthly_limit_micro_usd: 5_000_000 }, null],
      ['ai.budget.changed', 'ai_budget', id, { monthly_limit_micro_usd: 5_000_000 }, { monthly_limit_micro_usd: 2_000_000 }, 'Ajuste del piloto'],
    ]);
  });

  it.each([[-1], [1.5], [Number.MAX_SAFE_INTEGER + 1]])('refuses a limit of %d micro-USD', async (limit) => {
    const id = randomUUID();
    const change = withTenant(app, id, actor.userId, (trx) => setMonthlyBudget(trx, { organizationId: id, monthlyLimitMicroUsd: limit, actor }));
    await expect(change).rejects.toMatchObject({ code: 'invalid_request' });
  });
});

describe('profile registry (AI-D1)', () => {
  it('refuses a call whose profile changed under the same id', async () => {
    const id = randomUUID();
    await budget(pools.owner, id, 10_000_000);
    const original = PROFILES['embedding-titan-v2-1024'];
    const call = {
      requestId: randomUUID(),
      attempt: 1,
      organizationId: id,
      consumer: 'test.profiles',
      promptVersion: null,
      inputHash: '0'.repeat(64),
      inputItems: 1,
      inputBytes: 10,
      reservedMicroUsd: 1,
      createdAt: new Date(),
    };
    // Registers the profile as it is in the code.
    await reserve(app, { ...call, id: randomUUID(), profile: original });
    const edited = { ...original, maxPrice: { prompt: 999_000_000, completion: 0 } };
    const error = await reserve(app, { ...call, id: randomUUID(), attempt: 2, profile: edited }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AiError);
    expect((error as AiError).code).toBe('profile_mismatch');
  });
});