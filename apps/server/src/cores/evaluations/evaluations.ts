import { randomUUID } from 'node:crypto';
import { reasonText } from '@mezq/contracts/auth';
import type { EvaluationDetail, EvaluationEstimate, EvaluationState, EvaluationView } from '@mezq/contracts/evaluations';
import type { CaseContentV1 } from '@mezq/contracts/cases';
import type pg from 'pg';
import type { DB as EvaluationsDB } from '../../kernel/db/types/evaluations.ts';
import { now } from '../../kernel/clock.ts';
import { schemaDb } from '../../kernel/db.ts';
import { enqueue } from '../../kernel/jobs/queue.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { monthlyBudget, type Ai } from '../ai/index.ts';
import { record } from '../audit/index.ts';
import { beginEvaluation } from '../cases/index.ts';
import type { RequestContext } from '../identity/index.ts';
import { actions, RUN_ATTEMPTS, RUN_JOB, UUID, type Actor, type Trx } from './actions.ts';
import { estimate, evaluationDetail, listEvaluations, MAX_RESERVATION_MICRO_USD } from './channels.ts';
import { evaluationJobs, runVersions } from './jobs.ts';
import { CORPUS, type CorpusReader } from './snapshot.ts';

export interface EvaluationsOptions {
  /** The mezq_app pool. */
  pool: pg.Pool;
  /**
   * The AI gateway: embeddings for the queries, the one generation call per run. Without it (no
   * OpenRouter key) the reads still answer and every request or rerun is `ai_unavailable` (T23).
   */
  ai?: Pick<Ai, 'embed' | 'complete'>;
  /** For tests: the corpus is one active release for the whole platform (EVL-D8). */
  corpus?: CorpusReader;
  /**
   * For tests: every job the core queues (runs and reconciliations) is due only at this instant, in
   * the transaction that queues it. The evals harness parks its jobs this way (EVL-D10, decision 0004)
   * so that no ordinary worker ever takes them, and claims them by id itself.
   */
  jobsRunAfter?: Date;
  /**
   * For tests: the day a case counts as submitted on in what the model reads, instead of the real one.
   * The evals harness fixes it, so a replay sends the same input on any day (EVL-D10).
   */
  submittedOn?: (content: CaseContentV1) => string;
}

/** What request and rerun answer when they create or find a run. */
export type Requested = { evaluationId: string; runId: string; state: EvaluationState; created: boolean };

/**
 * Why a request or a rerun is refused: the case's own refusals (beginEvaluation, CAS-D8, CAS-D11),
 * a missing reason, an idempotency key used for something else, the month's budget, an evaluation
 * that is not failed or unknown (rerun), or a server without the AI gateway.
 */
export type EvaluationRefusal = 'invalid' | 'not_found' | 'forbidden' | 'not_ready' | 'stale' | 'in_progress' | 'reason_required' | 'key_reused' | 'budget_exhausted' | 'not_rerunnable' | 'ai_unavailable';

/** A refusal decided after the case was marked: thrown so the transaction rolls back. */
class Refused extends Error {
  readonly refusal: EvaluationRefusal | 'conflict';
  constructor(refusal: EvaluationRefusal | 'conflict') {
    super(refusal);
    this.refusal = refusal;
  }
}

const KEY = /^[\x21-\x7e]{1,200}$/;

/**
 * The evaluations core (decision 0016, docs/decisions/evaluations.md): requests and reruns, the reads
 * of the evaluation tab, and the jobs of its own worker lane.
 */
export function createEvaluations(options: EvaluationsOptions) {
  const db = schemaDb<EvaluationsDB>(options.pool, 'evaluations');
  const corpus = options.corpus ?? CORPUS;

  /** The evaluation an idempotency key already made, if it is the same order; `key_reused` if it is another's. */
  async function byKey(trx: Trx, organizationId: string, idempotencyKey: string, caseId: string, revisionId: string): Promise<Requested | 'key_reused' | undefined> {
    const row = await trx.selectFrom('evaluations').select(['id', 'case_id', 'revision_id', 'current_run_id', 'state']).where('organization_id', '=', organizationId).where('idempotency_key', '=', idempotencyKey).executeTakeFirst();
    if (!row) return undefined;
    if (row.case_id !== caseId || row.revision_id !== revisionId) return 'key_reused';
    return { evaluationId: row.id, runId: row.current_run_id, state: row.state as EvaluationState, created: false };
  }

  /** The rerun an idempotency key already made, if it is of the same evaluation. */
  async function rerunByKey(trx: Trx, organizationId: string, idempotencyKey: string, evaluationId: string): Promise<Requested | 'key_reused' | undefined> {
    const row = await trx.selectFrom('runs').select(['id', 'evaluation_id', 'state']).where('organization_id', '=', organizationId).where('idempotency_key', '=', idempotencyKey).executeTakeFirst();
    if (!row) return undefined;
    if (row.evaluation_id !== evaluationId) return 'key_reused';
    return { evaluationId, runId: row.id, state: row.state as EvaluationState, created: false };
  }

  /** Runs a command whose refusals after marking the case roll it back; a lost insert race answers with what the key holds. */
  async function command(organizationId: string, actor: Actor, fn: (trx: Trx) => Promise<Requested | EvaluationRefusal>, again: (trx: Trx) => Promise<Requested | 'key_reused' | undefined>): Promise<Requested | EvaluationRefusal> {
    try {
      return await withTenant(db, organizationId, actor.userId, fn);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      if (error.refusal !== 'conflict') return error.refusal;
      return (await withTenant(db, organizationId, actor.userId, again)) ?? 'key_reused';
    }
  }

  /** Whether what is left of the organization's month does not cover the largest reservation: said before queuing a run, though the reservation in ai still decides (AI-D4). */
  async function budgetSpent(trx: Trx, organizationId: string): Promise<boolean> {
    const budget = await monthlyBudget(trx, organizationId);
    return (budget.limitMicroUsd ?? 0) - budget.usedMicroUsd < MAX_RESERVATION_MICRO_USD;
  }

  /** Queues run `number` of an evaluation: its job (RUN_ATTEMPTS attempts) and its row. */
  async function queueRun(trx: Trx, organizationId: string, evaluationId: string, run: { id: string; number: number; idempotencyKey: string | null; reason: string | null; requestedBy: string }) {
    const job = await enqueue(trx, { kind: RUN_JOB, idempotencyKey: `${RUN_JOB}:${run.id}`, organizationId, subjectId: run.id, maxAttempts: RUN_ATTEMPTS, ...(options.jobsRunAfter ? { runAfter: options.jobsRunAfter } : {}) });
    const inserted = await trx
      .insertInto('runs')
      .values({
        id: run.id,
        organization_id: organizationId,
        evaluation_id: evaluationId,
        number: run.number,
        state: 'queued',
        idempotency_key: run.idempotencyKey,
        reason: run.reason,
        requested_by: run.requestedBy,
        job_id: job.id,
        ai_request_id: randomUUID(),
        ...runVersions(),
      })
      .onConflict((oc) => oc.columns(['organization_id', 'idempotency_key']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (!inserted) throw new Refused('conflict');
  }

  return {
    /** Whether this server can run evaluations: false without the AI gateway (no OpenRouter key). */
    aiAvailable: options.ai !== undefined,

    /**
     * Asks for an evaluation of a case's submitted revision (stage E4, «Ciclo, valla y leases» 1, 2
     * and 9), in one transaction: the same key for the same case and revision gives back the same
     * evaluation without queuing anything (SC-11), another order's key is `key_reused`; then what is
     * left of the month must cover the largest reservation (`budget_exhausted` creates nothing; the
     * reservation in ai still decides, AI-D4); beginEvaluation checks who acts and marks the case;
     * a revision evaluated before needs a reason; the evaluation and its first run are written, the
     * run's job queued and the request audited.
     */
    async request(input: { organizationId: string; caseId: string; revisionId: string; idempotencyKey: string; reason?: string | null; actor: Actor; ctx: RequestContext }): Promise<Requested | EvaluationRefusal> {
      const { organizationId, caseId, revisionId, idempotencyKey, actor } = input;
      if (!options.ai) return 'ai_unavailable';
      if (!KEY.test(idempotencyKey)) return 'invalid';
      const parsedReason = input.reason == null || input.reason.trim() === '' ? null : reasonText.safeParse(input.reason);
      if (parsedReason && !parsedReason.success) return 'invalid';
      const reason = parsedReason?.data ?? null;
      const again = (trx: Trx) => byKey(trx, organizationId, idempotencyKey, caseId, revisionId);
      return command(
        organizationId,
        actor,
        async (trx) => {
          const existing = await again(trx);
          if (existing) return existing;
          if (await budgetSpent(trx, organizationId)) return 'budget_exhausted';
          const start = await beginEvaluation(trx, organizationId, caseId, revisionId, actor.userId);
          if (typeof start === 'string') {
            // A request with the same key that committed while this one waited for the case.
            const raced = await again(trx);
            return raced ?? start;
          }
          if (start.previouslyEvaluated && reason === null) throw new Refused('reason_required');
          const evaluationId = randomUUID();
          const runId = randomUUID();
          // requested_at is the column's default, the database clock read now that beginEvaluation
          // holds the case's lock (REV-D4): E5's records filter evaluations by it.
          const created = await trx
            .insertInto('evaluations')
            .values({
              id: evaluationId,
              organization_id: organizationId,
              case_id: caseId,
              revision_id: revisionId,
              revision_sha256: start.contentSha256,
              rule_run_id: start.ruleRun?.id ?? null,
              ruleset_version: start.ruleRun?.rulesetVersion ?? null,
              ruleset_sha256: start.ruleRun?.rulesetSha256 ?? null,
              language: start.content.header.language,
              idempotency_key: idempotencyKey,
              requested_by: actor.userId,
              reason,
              state: 'queued',
              current_run_id: runId,
            })
            .onConflict((oc) => oc.columns(['organization_id', 'idempotency_key']).doNothing())
            .returning('id')
            .executeTakeFirst();
          if (!created) throw new Refused('conflict');
          await queueRun(trx, organizationId, evaluationId, { id: runId, number: 1, idempotencyKey: null, reason: null, requestedBy: actor.userId });
          await record(trx, {
            organizationId,
            actor: { ...actor, role: start.actorRole },
            action: start.previouslyEvaluated ? actions.reevaluationRequested : actions.requested,
            object: { type: 'evaluation', id: evaluationId },
            newValues: { case_id: caseId, revision_id: revisionId, revision_sha256: start.contentSha256, run_id: runId, number: 1, state: 'queued', max_reservation_micro_usd: MAX_RESERVATION_MICRO_USD },
            reason,
            requestId: input.ctx.requestId,
            ip: input.ctx.ip,
          });
          return { evaluationId, runId, state: 'queued', created: true };
        },
        again,
      );
    },

    /**
     * Runs a failed or unknown evaluation again, with a reason (stage E4, «Ciclo, valla y leases»
     * 10): its next run on the same snapshot, straight to dispatch, while the revision is still the
     * case's submission, by the same rule run (`stale` once it was submitted again), what is left of the
     * month covers it as it would a request (`budget_exhausted`), and the actor may write it (beginEvaluation). The same key for the same evaluation gives back the same run, also
     * when two arrive at once.
     */
    async rerun(input: { organizationId: string; evaluationId: string; idempotencyKey: string; reason: string; actor: Actor; ctx: RequestContext }): Promise<Requested | EvaluationRefusal> {
      const { organizationId, evaluationId, idempotencyKey, actor } = input;
      if (!options.ai) return 'ai_unavailable';
      if (!KEY.test(idempotencyKey)) return 'invalid';
      const parsed = reasonText.safeParse(input.reason ?? '');
      if (!parsed.success) return input.reason == null || String(input.reason).trim() === '' ? 'reason_required' : 'invalid';
      const again = (trx: Trx) => rerunByKey(trx, organizationId, idempotencyKey, evaluationId);
      return command(
        organizationId,
        actor,
        async (trx) => {
          const existing = await again(trx);
          if (existing) return existing;
          if (!UUID.test(evaluationId)) return 'not_found';
          const evaluation = await trx.selectFrom('evaluations').selectAll().where('organization_id', '=', organizationId).where('id', '=', evaluationId).forUpdate().executeTakeFirst();
          if (!evaluation) return 'not_found';
          // A rerun with the same key that committed while this one waited for the evaluation.
          const raced = await again(trx);
          if (raced) return raced;
          if (evaluation.state !== 'failed' && evaluation.state !== 'outcome_unknown') return 'not_rerunnable';
          if (await budgetSpent(trx, organizationId)) return 'budget_exhausted';
          const start = await beginEvaluation(trx, organizationId, evaluation.case_id, evaluation.revision_id, actor.userId);
          if (typeof start === 'string') return start;
          // The case was submitted again since (reopened and resubmitted: another rule run). Its rules
          // are not this evaluation's: a new evaluation evaluates that submission (EVL-D8).
          if ((start.ruleRun?.id ?? null) !== evaluation.rule_run_id) throw new Refused('stale');
          // A later evaluation of this submission completed: this one, completing now, would take the
          // case back to an older request and supersede the QA review of the newer (EVL-D8).
          const newer = await trx
            .selectFrom('evaluations')
            .select('id')
            .where('organization_id', '=', organizationId)
            .where('case_id', '=', evaluation.case_id)
            .where('rule_run_id', '=', evaluation.rule_run_id)
            .where('state', '=', 'completed')
            .where('requested_at', '>', evaluation.requested_at)
            .limit(1)
            .executeTakeFirst();
          if (newer) throw new Refused('not_rerunnable');
          const last = await trx.selectFrom('runs').select((eb) => eb.fn.max('number').as('n')).where('evaluation_id', '=', evaluationId).executeTakeFirstOrThrow();
          const runId = randomUUID();
          const number = (last.n ?? 0) + 1;
          await queueRun(trx, organizationId, evaluationId, { id: runId, number, idempotencyKey, reason: parsed.data, requestedBy: actor.userId });
          await trx.updateTable('evaluations').set({ state: 'queued', current_run_id: runId, updated_at: now() }).where('id', '=', evaluationId).execute();
          await record(trx, {
            organizationId,
            actor: { ...actor, role: start.actorRole },
            action: actions.rerunRequested,
            object: { type: 'evaluation', id: evaluationId },
            oldValues: { state: evaluation.state, run_id: evaluation.current_run_id },
            newValues: { run_id: runId, number, state: 'queued' },
            reason: parsed.data,
            requestId: input.ctx.requestId,
            ip: input.ctx.ip,
          });
          return { evaluationId, runId, state: 'queued', created: true };
        },
        again,
      );
    },

    /** The evaluations of a case, or of one revision, newest first. */
    listEvaluations(organizationId: string, userId: string, caseId: string, revisionId?: string): Promise<EvaluationView[]> {
      return withTenant(db, organizationId, userId, (trx) => listEvaluations(trx, organizationId, caseId, revisionId));
    },

    /** One evaluation with its runs, findings, cited passages, versions and cost; undefined when it is not there. */
    evaluationDetail(organizationId: string, userId: string, evaluationId: string): Promise<EvaluationDetail | undefined> {
      return withTenant(db, organizationId, userId, (trx) => evaluationDetail(trx, organizationId, evaluationId));
    },

    /** The largest reservation of one evaluation and what is left of the month. */
    estimate(organizationId: string, userId: string): Promise<EvaluationEstimate> {
      return withTenant(db, organizationId, userId, (trx) => estimate(trx, organizationId));
    },

    /** The kinds of the evaluations' own worker lane (main.ts); never the server's general worker. */
    jobKinds() {
      if (!options.ai) throw new Error('the evaluations worker needs the AI gateway');
      return evaluationJobs({ db, ai: options.ai, corpus, ...(options.jobsRunAfter ? { jobsRunAfter: options.jobsRunAfter } : {}), ...(options.submittedOn ? { submittedOn: options.submittedOn } : {}) });
    },
  };
}

export type Evaluations = ReturnType<typeof createEvaluations>;