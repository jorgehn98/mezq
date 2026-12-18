import { randomUUID } from 'node:crypto';
import type { Transaction } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { streamEvents } from '../audit/testing.ts';
import type { DB as AiDB } from '../../kernel/db/types/ai.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withTenant, withUser } from '../../kernel/tenant.ts';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { urls } from '../../kernel/testing/db.ts';
import { abandonDispatched, assertSeesEveryOrganization, monthlyBudget, reserve, setMonthlyBudget, staleReservations } from './calls.ts';
import { AiError } from './errors.ts';
import { PROFILES } from './profiles.ts';
import { aiPools, budget, fakeAi, platformBudget } from './testing/db.ts';

// ai.calls and ai.budgets straight on Postgres: row level security, the budget command and the
// profile registry (AI-D1, AI-D4, AI-D6).

const pools = aiPools();
const app = schemaDb<AiDB>(pools.app, 'ai');
afterAll(() => pools.end());

const actor = { userId: randomUUID(), name: 'Ana Admin', email: 'ana@example.test', role: 'org_admin' };

describe('AI row level security (AI-D6)', () => {
  it("shows an organization only its own calls and budget, and the platform's only outside any organization", async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    for (const id of [a, b]) await budget(pools.owner, id, 10_000_000);
    await platformBudget(pools.owner);
    const { ai } = fakeAi(pools.app, {}, { embeddingRecords: true });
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

  it('keeps the chain of old and new limits when two changes race to create the budget', async () => {
    const id = randomUUID();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    // The first change creates the row and holds its transaction open...
    const first = withTenant(app, id, actor.userId, async (trx) => {
      await setMonthlyBudget(trx, { organizationId: id, monthlyLimitMicroUsd: 1_000_000, actor });
      await held;
    });
    await expect.poll(async () => (await pools.owner.query("select 1 from pg_stat_activity where state = 'idle in transaction' and usename = 'mezq_app' and query ilike '%audit%'")).rowCount).toBeGreaterThan(0);
    // ...while the second starts and waits on it.
    const second = withTenant(app, id, actor.userId, (trx) => setMonthlyBudget(trx, { organizationId: id, monthlyLimitMicroUsd: 3_000_000, actor }));
    await expect
      .poll(async () => (await pools.owner.query("select 1 from pg_stat_activity where wait_event_type = 'Lock' and usename = 'mezq_app' and query ilike '%budgets%'")).rowCount)
      .toBeGreaterThan(0);
    release();
    await Promise.all([first, second]);

    const events = await streamEvents(id);
    expect(events.map((e) => [e.old_values, e.new_values])).toEqual([
      [{ monthly_limit_micro_usd: null }, { monthly_limit_micro_usd: 1_000_000 }],
      [{ monthly_limit_micro_usd: 1_000_000 }, { monthly_limit_micro_usd: 3_000_000 }],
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
/** One settled embeddings call of `organizationId`, with a budget for it. */
async function settledCall(organizationId: string): Promise<string> {
  await budget(pools.owner, organizationId, 10_000_000);
  const { ai } = fakeAi(pools.app, {}, { embeddingRecords: true });
  return (await ai.embed({ organizationId, profile: 'embedding-titan-v2-1024', purpose: 'query', texts: ['a'], consumer: 'test.calls' })).callId;
}

describe('ai.calls is written twice: reserved, then settled (AI-D3)', () => {

  it('refuses any change to a settled row, even its settlement columns', async () => {
    const id = randomUUID();
    const callId = await settledCall(id);
    const change = withTenant(app, id, null, (trx) => trx.updateTable('calls').set({ cost_micro_usd: 0 }).where('id', '=', callId).execute());
    await expect(change).rejects.toMatchObject({ code: 'P0001' });
    // Not even the owner of the table can.
    await expect(pools.owner.query('update ai.calls set cost_micro_usd = 0 where id = $1', [callId])).rejects.toMatchObject({ code: 'P0001' });
  });

  it('lets the application change only the settlement columns of a dispatched row', async () => {
    const id = randomUUID();
    await budget(pools.owner, id, 10_000_000);
    const callId = randomUUID();
    await reserve(app, {
      id: callId,
      requestId: randomUUID(),
      attempt: 1,
      organizationId: id,
      profile: PROFILES['embedding-titan-v2-1024'],
      consumer: 'test.immutable',
      promptVersion: null,
      inputHash: '0'.repeat(64),
      inputItems: 1,
      inputBytes: 10,
      reservedMicroUsd: 5,
      createdAt: new Date(),
    });
    const lower = withTenant(app, id, null, (trx) => trx.updateTable('calls').set({ reserved_micro_usd: 0 }).where('id', '=', callId).execute());
    await expect(lower).rejects.toMatchObject({ code: '42501' });
  });
});

describe('staleReservations', () => {
  it('lists the attempts still dispatched before the cut, of every organization', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    const insert = (org: string, minutesAgo: number) =>
      pools.owner.query(
        `insert into ai.calls (id, request_id, attempt, organization_id, kind, profile_id, profile_hash, consumer, input_hash,
           input_items, input_bytes, status, reserved_micro_usd, created_at)
         select gen_random_uuid(), gen_random_uuid(), 1, $1, 'embedding', id, hash, 'test.stale', repeat('0', 64), 1, 1,
           'dispatched', 7, now() - make_interval(mins => $2) from ai.profiles where id = 'embedding-titan-v2-1024'`,
        [org, minutesAgo],
      );
    await settledCall(a); // registers the profile
    await insert(a, 90);
    await insert(b, 61);
    await insert(b, 5);
    const owner = schemaDb<AiDB>(pools.owner, 'ai');
    const stale = (await staleReservations(owner, new Date(Date.now() - 3_600_000))).filter((s) => s.scope === a || s.scope === b);
    expect(stale.map((s) => [s.scope, s.consumer, s.reservedMicroUsd])).toEqual([
      [a, 'test.stale', 7],
      [b, 'test.stale', 7],
    ]);
  });
});

describe('abandonDispatched (AI-D4)', () => {
  /** An attempt inserted as the owner: dispatched, or settled as failed, reserved `minutesAgo`. */
  const attempt = (org: string, requestId: string, n: number, minutesAgo: number, settled = false) =>
    pools.owner.query(
      `insert into ai.calls (id, request_id, attempt, organization_id, kind, profile_id, profile_hash, consumer, input_hash,
         input_items, input_bytes, status, error_code, cost_micro_usd, reserved_micro_usd, created_at, finished_at)
       select gen_random_uuid(), $2, $3, $1, 'completion', id, hash, 'test.abandon', repeat('0', 64), 1, 1,
         case when $5 then 'failed' else 'dispatched' end, case when $5 then 'test' end, case when $5 then 0 end, 9,
         now() - make_interval(mins => $4), case when $5 then now() end
       from ai.profiles where id = 'embedding-titan-v2-1024'`,
      [org, requestId, n, minutesAgo, settled],
    );
  const statuses = async (requestId: string) =>
    (await pools.owner.query<{ attempt: number; organization_id: string; status: string; error_code: string | null; cost_micro_usd: string | null }>(
      'select attempt, organization_id, status, error_code, cost_micro_usd from ai.calls where request_id = $1 order by attempt',
      [requestId],
    )).rows.map((r) => [r.attempt, r.organization_id, r.status, r.error_code, r.cost_micro_usd]);

  it('settles as unknown only the dispatched attempts of that request and organization reserved before the cut', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    await settledCall(a); // registers the profile
    const [request, other] = [randomUUID(), randomUUID()];
    await attempt(a, request, 1, 30, true); // already settled
    await attempt(a, request, 2, 20); // left behind
    await attempt(a, request, 3, 1); // newer than the cut: may still be in flight
    await attempt(b, request, 4, 20); // the same request id, another organization
    await attempt(a, other, 1, 20); // another request

    const cut = new Date(Date.now() - 5 * 60_000);
    expect(await withTenant(app, a, null, (trx) => abandonDispatched(trx, a, request, cut))).toBe(1);
    expect(await statuses(request)).toEqual([
      [1, a, 'failed', 'test', '0'],
      [2, a, 'outcome_unknown', 'abandoned', null],
      [3, a, 'dispatched', null, null],
      [4, b, 'dispatched', null, null],
    ]);
    expect(await statuses(other)).toEqual([[1, a, 'dispatched', null, null]]);
    // Again, nothing left to settle; and from another organization's scope, nothing visible.
    expect(await withTenant(app, a, null, (trx) => abandonDispatched(trx, a, request, cut))).toBe(0);
    expect(await withTenant(app, b, null, (trx) => abandonDispatched(trx, a, request, cut))).toBe(0);
  });

  it('keeps an abandoned attempt counted at its reservation (9 micro-USD) in the month it was reserved', async () => {
    await settledCall(randomUUID()); // registers the profile; this organization has no other call
    const id = randomUUID();
    const request = randomUUID();
    await attempt(id, request, 1, 20);
    const { rows } = await pools.owner.query<{ created_at: Date }>('select created_at from ai.calls where request_id = $1', [request]);
    // The month of the reservation, whatever the clock says now.
    const reservedAt = rows[0]?.created_at as Date;
    const used = () => withTenant(app, id, null, async (trx) => (await monthlyBudget(trx, id, reservedAt)).usedMicroUsd);
    expect(await used()).toBe(9);
    expect(await withTenant(app, id, null, (trx) => abandonDispatched(trx, id, request, new Date()))).toBe(1);
    expect(await used()).toBe(9);
  });
});

describe('pnpm ai:stale-calls', () => {
  it('refuses a role that cannot see every organization, before reading', async () => {
    await expect(assertSeesEveryOrganization(app)).rejects.toThrow('stale calls need a role that bypasses row level security');
    await expect(assertSeesEveryOrganization(schemaDb<AiDB>(pools.owner, 'ai'))).resolves.toBeUndefined();

    const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
    const result = spawnSync(process.execPath, ['scripts/ai-stale-calls.mjs'], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', MEZQ_AI_OPS_DATABASE_URL: urls.app },
      timeout: 30_000,
    });
    expect([result.status, result.stdout, result.stderr]).toEqual([2, '', 'ai-stale-calls: stale calls need a role that bypasses row level security\n']);
  });
});
