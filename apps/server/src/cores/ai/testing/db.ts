import pg from 'pg';
import { urls } from '../../../kernel/testing/db.ts';
import { createAi, type AiOptions } from '../gateway.ts';
import { fakeOpenRouter } from './fake-openrouter.ts';

// Shared by the AI database tests. Each test uses organizations of its own (random ids), so tests
// running in parallel never share a budget.

/** mezq_app and owner pools; the owner reads ai.calls without row level security. */
export function aiPools(max = 4) {
  const app = new pg.Pool({ connectionString: urls.app, max });
  const owner = new pg.Pool({ connectionString: urls.admin, max: 2 });
  return { app, owner, end: () => Promise.all([app.end(), owner.end()]) };
}

/** A gateway on the fake, with no waits between attempts. */
export function fakeAi(pool: pg.Pool, options: Partial<AiOptions> = {}, fakeOptions: Parameters<typeof fakeOpenRouter>[0] = {}) {
  const fake = fakeOpenRouter(fakeOptions);
  const ai = createAi({ pool, apiKey: 'sk-or-test', fetch: fake.fetch, retryDelayMs: 0, lookupAttempts: 2, lookupDelayMs: 0, ...options });
  return { fake, ai };
}

/** The platform's monthly limit every database test relies on: 1 000 USD, far above what any spends. */
export const PLATFORM_TEST_BUDGET = 1_000_000_000;

/**
 * Makes sure the platform has at least PLATFORM_TEST_BUDGET. The platform has one budget for every
 * test file running in parallel, so tests only ever raise it to this value, never set their own, and
 * none of them races another's limit.
 */
export async function platformBudget(owner: pg.Pool): Promise<void> {
  await owner.query(
    `insert into ai.budgets (organization_id, monthly_limit_micro_usd) values (null, $1)
     on conflict (scope) do update set monthly_limit_micro_usd = greatest(ai.budgets.monthly_limit_micro_usd, excluded.monthly_limit_micro_usd)`,
    [PLATFORM_TEST_BUDGET],
  );
}

/** Sets an organization's monthly limit straight in the table, as the owner (setMonthlyBudget has its own test). */
export async function budget(owner: pg.Pool, organizationId: string, microUsd: number): Promise<void> {
  await owner.query(
    `insert into ai.budgets (organization_id, monthly_limit_micro_usd) values ($1, $2)
     on conflict (scope) do update set monthly_limit_micro_usd = excluded.monthly_limit_micro_usd`,
    [organizationId, microUsd],
  );
}

export interface CallRow {
  id: string;
  request_id: string;
  attempt: number;
  status: string;
  error_code: string | null;
  reserved_micro_usd: string;
  cost_micro_usd: string | null;
  provider: string | null;
  model: string | null;
  data_region: string | null;
  input_hash: string;
  input_items: number;
  input_bytes: number;
  output_hash: string | null;
  generation_id: string | null;
  prompt_version: string | null;
  consumer: string;
}

/** Every ai.calls row of an organization (null: the platform), oldest attempt first. */
export async function callsOf(owner: pg.Pool, organizationId: string | null): Promise<CallRow[]> {
  const { rows } = await owner.query<CallRow>(
    'select * from ai.calls where organization_id is not distinct from $1 order by created_at, attempt',
    [organizationId],
  );
  return rows;
}
/**
 * Moves back the reservation time of a request's attempts still dispatched, as the owner, as minutes
 * passing would: for the tests of a reconciliation that settles only attempts that can no longer be
 * in flight (abandonDispatched's olderThan).
 */
export async function ageDispatched(owner: pg.Pool, requestId: string, ms: number): Promise<void> {
  await owner.query("update ai.calls set created_at = created_at - $2::int * interval '1 millisecond' where request_id = $1 and status = 'dispatched'", [requestId, ms]);
}
