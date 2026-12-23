import { microUsdOf, usdAmount, type AiBudgetView } from '@mezq/contracts/ai';
import { sql, type Kysely, type Transaction } from 'kysely';
import type pg from 'pg';
import { record, defineAction, type AuditActor } from '../audit/index.ts';
import { holdUnsuspended } from '../organizations/index.ts';
import type { DB as AiDB } from '../../kernel/db/types/ai.ts';
import { now } from '../../kernel/clock.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { monthStart } from './cost.ts';
import { AiError } from './errors.ts';
import { profileHash, type Profile } from './profiles.ts';

export type AiDb = Kysely<AiDB>;

const budgetChanged = defineAction('ai.budget.changed', { reason: 'optional' });

/**
 * Runs `fn` in a transaction of the organization's scope, or, for the platform (null), in one
 * outside any organization, where only the platform's rows are visible (AI-D6). The AI core acts
 * as the system: no user is set.
 */
export function inScope<T>(db: AiDb, organizationId: string | null, fn: (trx: Transaction<AiDB>) => Promise<T>): Promise<T> {
  return organizationId === null ? db.transaction().execute(fn) : withTenant(db, organizationId, null, fn);
}

/** An attempt about to be sent: its ai.calls row as reserved. */
export interface NewCall {
  id: string;
  requestId: string;
  attempt: number;
  organizationId: string | null;
  profile: Profile;
  consumer: string;
  promptVersion: string | null;
  inputHash: string;
  inputItems: number;
  inputBytes: number;
  reservedMicroUsd: number;
  createdAt: Date;
}

/**
 * Registers the profile on first use and checks that the id still has the same definition: a
 * changed profile must ship under a new id (AI-D1). ON CONFLICT keeps the first registration when
 * two calls race.
 */
async function registerProfile(trx: Transaction<AiDB>, profile: Profile): Promise<string> {
  const hash = profileHash(profile);
  await trx
    .insertInto('profiles')
    .values({ id: profile.id, hash, definition: JSON.stringify(profile) })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
  const registered = await trx.selectFrom('profiles').select('hash').where('id', '=', profile.id).executeTakeFirstOrThrow();
  if (registered.hash !== hash) throw new AiError('profile_mismatch', `${profile.id} is registered with another definition`);
  return hash;
}

/**
 * What the month of `at` has used: each attempt's cost once known, and its reservation while it is
 * in flight or its outcome is unknown (AI-D4). Inside the scope of `organizationId` (or the platform's).
 */
async function monthUsed(trx: Kysely<AiDB>, organizationId: string | null, at: Date): Promise<number> {
  const { used } = await trx
    .selectFrom('calls')
    .select(sql<string>`coalesce(sum(case when status in ('dispatched', 'outcome_unknown') then reserved_micro_usd else coalesce(cost_micro_usd, 0) end), 0)`.as('used'))
    .where('organization_id', organizationId === null ? 'is' : '=', organizationId)
    .where('created_at', '>=', monthStart(at))
    .executeTakeFirstOrThrow();
  return Number(used);
}

/**
 * Reserves the worst case of `call` against its month's budget and writes the attempt as
 * `dispatched`, in one transaction that commits before anything is sent (AI-D4). The budget row is
 * locked for update, so the reservations of one organization are taken one at a time and their
 * sum never passes the limit, whatever runs concurrently. The month's use counts each attempt's
 * cost once known, and its reservation while it is in flight or its outcome is unknown.
 *
 * Every call to a provider for an organization comes through here first, retries included, so this is
 * where the work of a suspended one stops (`organization_suspended`): its row is share-locked before
 * the budget's, and what was already sent settles as usual.
 */
export async function reserve(db: AiDb, call: NewCall): Promise<void> {
  await inScope(db, call.organizationId, async (trx) => {
    if (call.organizationId !== null && !(await holdUnsuspended(trx, call.organizationId))) throw new AiError('organization_suspended', 'the organization is suspended');
    const hash = await registerProfile(trx, call.profile);
    const scope = call.organizationId ?? 'platform';
    const budget = await trx.selectFrom('budgets').select('monthly_limit_micro_usd').where('scope', '=', scope).forUpdate().executeTakeFirst();
    const limit = Number(budget?.monthly_limit_micro_usd ?? 0);
    const used = await monthUsed(trx, call.organizationId, call.createdAt);
    if (used + call.reservedMicroUsd > limit) throw new AiError('budget_exhausted', `${scope} cannot cover this call this month`);
    const inserted = trx
      .insertInto('calls')
      .values({
        id: call.id,
        request_id: call.requestId,
        attempt: call.attempt,
        organization_id: call.organizationId,
        kind: call.profile.kind,
        profile_id: call.profile.id,
        profile_hash: hash,
        consumer: call.consumer,
        prompt_version: call.promptVersion,
        input_hash: call.inputHash,
        input_items: call.inputItems,
        input_bytes: call.inputBytes,
        status: 'dispatched',
        reserved_micro_usd: call.reservedMicroUsd,
        created_at: call.createdAt,
      })
      .execute();
    // A caller's request id another call already used (unique with the attempt): nothing is sent.
    await inserted.catch((error: unknown) => {
      const e = error as { code?: unknown; constraint?: unknown } | null;
      if (e?.code === '23505' && e.constraint === 'calls_request_id_attempt_key') throw new AiError('invalid_request', 'the request id is already used');
      throw error;
    });
  });
}

/** How an attempt ended, as ai.calls records it. Identifiers, counts and hashes only. */
export interface Settlement {
  status: 'succeeded' | 'rejected_route' | 'failed' | 'outcome_unknown';
  errorCode: string | null;
  /** Null while unknown: the reservation then keeps counting against the budget. */
  costMicroUsd: number | null;
  generationId?: string | null;
  provider?: string | null;
  model?: string | null;
  dataRegion?: string | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
  outputHash?: string | null;
  latencyMs: number;
  finishedAt: Date;
}

/**
 * Settles a dispatched attempt, which must be exactly one row: a settled row is never rewritten (the
 * `dispatched` filter here, and a trigger in the database), so finding none means something else
 * settled it and this outcome must not be taken as recorded.
 */
export async function settle(db: AiDb, organizationId: string | null, callId: string, s: Settlement): Promise<void> {
  const result = await inScope(db, organizationId, (trx) =>
    trx
      .updateTable('calls')
      .set({
        status: s.status,
        error_code: s.errorCode,
        cost_micro_usd: s.costMicroUsd,
        generation_id: s.generationId ?? null,
        provider: s.provider ?? null,
        model: s.model ?? null,
        data_region: s.dataRegion ?? null,
        prompt_tokens: s.promptTokens ?? null,
        completion_tokens: s.completionTokens ?? null,
        output_hash: s.outputHash ?? null,
        latency_ms: Math.round(s.latencyMs),
        finished_at: s.finishedAt,
      })
      .where('id', '=', callId)
      .where('status', '=', 'dispatched')
      .executeTakeFirst(),
  );
  if (result.numUpdatedRows !== 1n) throw new Error('the attempt is not dispatched');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Settles as `outcome_unknown` (`abandoned`, cost unknown) the attempts of one request of the
 * organization in scope that are still `dispatched` and were reserved before `olderThan`: a
 * process that stopped mid-call left them, and nobody else will settle them (AI-D4). Their
 * reservation keeps counting, as any unknown outcome's. The same path as `settle`: only a dispatched
 * row moves, once, and a late settlement of it then fails (record_failed). Runs in the caller's
 * withTenant transaction; returns how many it settled.
 */
export async function abandonDispatched<DB>(trx: Transaction<DB>, organizationId: string, requestId: string, olderThan: Date): Promise<number> {
  if (!UUID.test(organizationId) || !UUID.test(requestId)) throw new AiError('invalid_request', 'organization and request ids are UUIDs');
  const db = (trx as unknown as AiDb).withoutPlugins().withSchema('ai');
  const result = await db
    .updateTable('calls')
    .set({ status: 'outcome_unknown', error_code: 'abandoned', cost_micro_usd: null, finished_at: now() })
    .where('organization_id', '=', organizationId)
    .where('request_id', '=', requestId)
    .where('status', '=', 'dispatched')
    .where('created_at', '<', olderThan)
    .executeTakeFirst();
  return Number(result.numUpdatedRows);
}

/** One attempt of a request as ai.calls records it: identifiers, counts, money and the route, never content. */
export interface RequestCall {
  callId: string;
  attempt: number;
  status: 'dispatched' | 'succeeded' | 'rejected_route' | 'failed' | 'outcome_unknown';
  errorCode: string | null;
  reservedMicroUsd: number;
  /** Null while dispatched or unknown: the reservation counts instead. */
  costMicroUsd: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  provider: string | null;
  model: string | null;
  latencyMs: number | null;
  createdAt: Date;
  finishedAt: Date | null;
}

/**
 * The attempts of one request of the organization in scope, in order: what an evaluation shows of its
 * call and records in its manifest (SC-15). Empty when the request has none there.
 */
export async function requestCalls<DB>(trx: Transaction<DB>, organizationId: string, requestId: string): Promise<RequestCall[]> {
  if (!UUID.test(organizationId) || !UUID.test(requestId)) throw new AiError('invalid_request', 'organization and request ids are UUIDs');
  const rows = await (trx as unknown as AiDb)
    .withoutPlugins()
    .withSchema('ai')
    .selectFrom('calls')
    .select(['id', 'attempt', 'status', 'error_code', 'reserved_micro_usd', 'cost_micro_usd', 'prompt_tokens', 'completion_tokens', 'provider', 'model', 'latency_ms', 'created_at', 'finished_at'])
    .where('organization_id', '=', organizationId)
    .where('request_id', '=', requestId)
    .orderBy('attempt')
    .execute();
  return rows.map((r) => ({
    callId: r.id,
    attempt: r.attempt,
    status: r.status as RequestCall['status'],
    errorCode: r.error_code,
    reservedMicroUsd: Number(r.reserved_micro_usd),
    costMicroUsd: r.cost_micro_usd === null ? null : Number(r.cost_micro_usd),
    promptTokens: r.prompt_tokens,
    completionTokens: r.completion_tokens,
    provider: r.provider,
    model: r.model,
    latencyMs: r.latency_ms,
    createdAt: r.created_at,
    finishedAt: r.finished_at,
  }));
}

/**
 * Throws unless the connection's role sees every organization (superuser or BYPASSRLS, like the
 * migration owner), as the stale reservation alert needs: under mezq_app it would see none and report
 * all is well.
 */
export async function assertSeesEveryOrganization(db: AiDb): Promise<void> {
  const { rows } = await sql<{ ok: boolean }>`
    select rolsuper or rolbypassrls as ok from pg_catalog.pg_roles where rolname = current_user`.execute(db);
  if (!rows[0]?.ok) throw new Error('stale calls need a role that bypasses row level security');
}

/** An attempt still `dispatched`: in flight, or left behind by a process that ended mid-call. */
export interface StaleReservation {
  id: string;
  scope: string;
  consumer: string;
  reservedMicroUsd: number;
  createdAt: Date;
}

/**
 * Attempts `dispatched` since before `olderThan`. No call runs that long (the longest profile
 * timeout is minutes), so each one is a reservation a stopped process left counting against its
 * month (AI-D4) until E4's reconciliation settles it. Read it with a role that bypasses row level
 * security, to see every organization: `pnpm ai:stale-calls`.
 */
export async function staleReservations(db: AiDb, olderThan: Date): Promise<StaleReservation[]> {
  const rows = await db
    .selectFrom('calls')
    .select(['id', 'organization_id', 'consumer', 'reserved_micro_usd', 'created_at'])
    .where('status', '=', 'dispatched')
    .where('created_at', '<', olderThan)
    .orderBy('created_at')
    .execute();
  return rows.map((r) => ({
    id: r.id,
    scope: r.organization_id ?? 'platform',
    consumer: r.consumer,
    reservedMicroUsd: Number(r.reserved_micro_usd),
    createdAt: r.created_at,
  }));
}

export interface BudgetChange {
  /** The organization in the caller's withTenant scope, or null for the platform's budget. */
  organizationId: string | null;
  monthlyLimitMicroUsd: number;
  actor: AuditActor;
  reason?: string | null;
  requestId?: string | null;
  /** The client IP of the request that changed it, as every audited command records. */
  ip?: string | null;
}

/**
 * Sets the monthly AI budget of an organization (in the caller's withTenant transaction) or of the
 * platform (outside any organization scope), and records `ai.budget.changed` with the old and new
 * limit in the same transaction, as its last step (AUD-D2). Consumers: the organization settings
 * (an administrator) and the operator; until their screens exist, tests and scripts.
 */
export async function setMonthlyBudget<DB>(trx: Transaction<DB>, change: BudgetChange): Promise<void> {
  if (!Number.isSafeInteger(change.monthlyLimitMicroUsd) || change.monthlyLimitMicroUsd < 0) {
    throw new AiError('invalid_request', 'the monthly limit is a whole, non-negative number of micro-USD');
  }
  const db = (trx as unknown as AiDb).withoutPlugins().withSchema('ai');
  const scope = change.organizationId ?? 'platform';
  // Creating the row first makes a concurrent creator wait on it and then take the update path,
  // where it reads the value this one committed: each event's old value is the previous event's new
  // value, even when two changes race to create the budget.
  const created = await db
    .insertInto('budgets')
    .values({ organization_id: change.organizationId, monthly_limit_micro_usd: change.monthlyLimitMicroUsd })
    .onConflict((oc) => oc.column('scope').doNothing())
    .returning('scope')
    .executeTakeFirst();
  let previous: number | null = null;
  if (created === undefined) {
    const row = await db.selectFrom('budgets').select('monthly_limit_micro_usd').where('scope', '=', scope).forUpdate().executeTakeFirstOrThrow();
    previous = Number(row.monthly_limit_micro_usd);
    await db.updateTable('budgets').set({ monthly_limit_micro_usd: change.monthlyLimitMicroUsd, updated_at: now() }).where('scope', '=', scope).execute();
  }
  await record(trx, {
    organizationId: change.organizationId,
    actor: change.actor,
    action: budgetChanged,
    object: { type: 'ai_budget', id: scope },
    oldValues: { monthly_limit_micro_usd: previous },
    newValues: { monthly_limit_micro_usd: change.monthlyLimitMicroUsd },
    reason: change.reason ?? null,
    requestId: change.requestId ?? null,
    ip: change.ip ?? null,
  });
}
/** The default monthly limit of a new organization (owner, 2026-12-17): 50 USD (AI-D4). */
export const DEFAULT_ORG_BUDGET_USD = '50';

/**
 * The default monthly limit of new organizations in micro-USD, from MEZQ_DEFAULT_ORG_AI_BUDGET_USD
 * (decimal USD, at most two decimals) or DEFAULT_ORG_BUDGET_USD. Throws at startup on anything else,
 * so a typo never creates organizations with a limit nobody chose.
 */
export function defaultBudgetFromEnv(env: Record<string, string | undefined> = process.env): number {
  const raw = env.MEZQ_DEFAULT_ORG_AI_BUDGET_USD ?? DEFAULT_ORG_BUDGET_USD;
  if (!usdAmount.safeParse(raw).success) throw new Error('MEZQ_DEFAULT_ORG_AI_BUDGET_USD must be a USD amount such as 50 or 49.50');
  return microUsdOf(raw);
}

/**
 * An organization's AI budget in the month of `at`, read in the caller's scope of that organization;
 * null is the platform's, read outside any organization.
 */
export async function monthlyBudget<DB>(trx: Transaction<DB>, organizationId: string | null, at: Date = now()): Promise<AiBudgetView> {
  const db = (trx as unknown as AiDb).withoutPlugins().withSchema('ai');
  const row = await db.selectFrom('budgets').select('monthly_limit_micro_usd').where('scope', '=', organizationId ?? 'platform').executeTakeFirst();
  return {
    month: monthStart(at).toISOString().slice(0, 7),
    limitMicroUsd: row ? Number(row.monthly_limit_micro_usd) : null,
    usedMicroUsd: await monthUsed(db, organizationId, at),
  };
}

async function authorizedChange<R extends string>(trx: Transaction<AiDB>, change: BudgetChange, authorize: (trx: Transaction<AiDB>) => Promise<'ok' | R>): Promise<'done' | Exclude<R, 'ok'>> {
  const allowed = await authorize(trx);
  if (allowed !== 'ok') return allowed as Exclude<R, 'ok'>;
  await setMonthlyBudget(trx, change);
  return 'done';
}

/**
 * The budget's reads and the operator's change for one organization, each in its own transaction of
 * that organization's scope: the operator console and the organization's administration (AI-D4).
 */
export function organizationBudgets(pool: pg.Pool) {
  const db: AiDb = schemaDb<AiDB>(pool, 'ai');
  return {
    overview: (organizationId: string) => withTenant(db, organizationId, null, (trx) => monthlyBudget(trx, organizationId)),
    /** `authorize` runs first, in the change's transaction, and holds what it checked until the commit (ORG-D2). */
    change: <R extends string>(change: BudgetChange & { organizationId: string; actor: AuditActor & { userId: string } }, authorize: (trx: Transaction<AiDB>) => Promise<'ok' | R>) =>
      withTenant(db, change.organizationId, change.actor.userId, (trx) => authorizedChange(trx, change, authorize)),
  };
}

export type OrganizationBudgets = ReturnType<typeof organizationBudgets>;

/**
 * The platform's budget (the regulatory corpus' indexing and regression, CRP-D3): its read and the
 * operator's change, outside any organization, recorded on the platform stream (AI-D4).
 */
export function platformBudget(pool: pg.Pool) {
  const db: AiDb = schemaDb<AiDB>(pool, 'ai');
  return {
    overview: () => inScope(db, null, (trx) => monthlyBudget(trx, null)),
    /** `authorize`, as in organizationBudgets. */
    change: <R extends string>(change: Omit<BudgetChange, 'organizationId'> & { actor: AuditActor & { userId: string } }, authorize: (trx: Transaction<AiDB>) => Promise<'ok' | R>) =>
      inScope(db, null, (trx) => authorizedChange(trx, { ...change, organizationId: null }, authorize)),
  };
}

export type PlatformBudget = ReturnType<typeof platformBudget>;
