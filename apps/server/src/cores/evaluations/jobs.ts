import { randomUUID } from 'node:crypto';
import type { CaseContentV1 } from '@mezq/contracts/cases';
import type { EvaluationErrorCode, RunCounts } from '@mezq/contracts/evaluations';
import type { Selectable } from 'kysely';
import { now } from '../../kernel/clock.ts';
import type { Evaluations, Runs } from '../../kernel/db/types/evaluations.ts';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { enqueue, holdsClaim, type ClaimedJob, type FailedJob } from '../../kernel/jobs/queue.ts';
import { JobError, type JobHandler, type JobKind } from '../../kernel/jobs/worker.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { abandonDispatched, AiError, createPseudonymizer, PROFILES, profileHash, pseudonymTerms, pseudonymTermsSha256, PSEUDONYM_SCHEME_VERSION, requestCalls, validatePseudonymTerms, type Ai } from '../ai/index.ts';
import { record } from '../audit/index.ts';
import { endEvaluation, revisionSnapshot, type EvaluationOutcome } from '../cases/index.ts';
import { actions, AI_FAILURE, ATTEMPT_IN_FLIGHT_MS, COMPLETION_PROFILE, CONSUMER, RECONCILE_AFTER_MS, RECONCILE_JOB, RUN_JOB, runCodeOf, SYSTEM, type EvaluationsDb, type Trx } from './actions.ts';
import { MAX_REQUEST_BYTES, sentTexts } from './context.ts';
import { EvaluationOutputError, OUTPUT_FORMAT, OUTPUT_SCHEMA_SHA256, OUTPUT_SCHEMA_VERSION, parseEvaluationOutput } from './output.ts';
import { buildMessages, PROMPT_SHA256, PROMPT_VERSION, requestBytes } from './prompt.ts';
import { embedQueries, freeze, prepare, retrieve, storedSnapshot, unchanged, type CorpusReader, type Prepared } from './snapshot.ts';
import { applyVerification } from './verify.ts';

// The run's cycle (stage E4, «Ciclo, valla y leases»; EVL-D8): freeze once per evaluation, the
// fence to `dispatched` with a token, the one generation call, and the result written only under
// that token. A run found `dispatched` is never sent again: it ends `outcome_unknown`.

type RunRow = Selectable<Runs>;
type EvaluationRow = Selectable<Evaluations>;
type Locked = { run: RunRow; evaluation: EvaluationRow };

const TERMINAL = ['completed', 'failed', 'outcome_unknown'];

/** How many times one claim retrieves again, with the vectors it has, because what it read changed before the snapshot was written. */
const MAX_RETRIEVALS = 3;

/**
 * The profile, prompt and output schema of this process, with their hashes. A run gets them when it
 * is queued and again at its dispatch, in the fence's update, from the constants its call uses: a
 * release in between leaves it saying what was sent, not what was current when it was asked for.
 */
export const runVersions = () => ({
  profile_id: COMPLETION_PROFILE,
  profile_hash: profileHash(PROFILES[COMPLETION_PROFILE]),
  prompt_version: PROMPT_VERSION,
  prompt_sha256: PROMPT_SHA256,
  output_schema_version: OUTPUT_SCHEMA_VERSION,
  output_schema_sha256: OUTPUT_SCHEMA_SHA256,
});

/**
 * Only the claim that owns the run's job writes on the run (EVL-D8): checked first in each of the
 * handler's transactions, which then holds the job's row so it cannot change owner before the
 * commit. A claim whose lease ran out while it waited (on embeddings, a build, a lock) writes nothing and
 * fails retryably; its failure is not recorded either (the kernel's fail needs the token), so the
 * owner's run goes on untouched.
 */
async function assertOwner(trx: Trx, job: ClaimedJob): Promise<void> {
  if (!(await holdsClaim(trx, job))) throw new JobError('claim_lost', true);
}

/** The run and its evaluation, the run's row locked until the transaction ends. */
async function lockRun(trx: Trx, runId: string): Promise<Locked | undefined> {
  const run = await trx.selectFrom('runs').selectAll().where('id', '=', runId).forUpdate().executeTakeFirst();
  if (!run) return undefined;
  const evaluation = await trx.selectFrom('evaluations').selectAll().where('id', '=', run.evaluation_id).executeTakeFirstOrThrow();
  return { run, evaluation };
}

async function setState(trx: Trx, { run, evaluation }: Locked, state: 'retrieving' | 'dispatched', extra: Partial<{ dispatch_token: string; dispatched_at: Date; input_sha256: string } & ReturnType<typeof runVersions>> = {}) {
  await trx.updateTable('runs').set({ state, ...extra }).where('id', '=', run.id).execute();
  await trx.updateTable('evaluations').set({ state, updated_at: now() }).where('id', '=', evaluation.id).execute();
}

export type Ending = { state: 'failed'; code: EvaluationErrorCode } | { state: 'outcome_unknown' };

/**
 * Ends the case's evaluation mark (CAS-D11) and throws unless it ended: `done`, `unchanged` (ended
 * before) or `stale` (reopened since, so the mark is gone) all leave the case unmarked; anything
 * else would leave this evaluation's outcome out of the case, and the transaction rolls back.
 */
async function endMark(trx: Trx, evaluation: EvaluationRow, outcome: EvaluationOutcome): Promise<void> {
  const result = await endEvaluation(trx, evaluation.organization_id, evaluation.case_id, evaluation.revision_id, outcome);
  if (result !== 'done' && result !== 'unchanged' && result !== 'stale') throw new Error(`the case's evaluation did not end: ${result}`);
}

/**
 * Ends a locked, unfinished run as failed or with its outcome unknown, in the caller's transaction:
 * the run and its evaluation, the case's mark (endEvaluation), for an unknown outcome the
 * reconciliation of its ai.calls once no call can be in flight (or at `jobsRunAfter`, the tests'
 * parking, RunOptions), and the audit event, last (AUD-D2).
 */
export async function endRun(trx: Trx, locked: Locked, ending: Ending, jobsRunAfter?: Date): Promise<void> {
  const { run, evaluation } = locked;
  const code = ending.state === 'failed' ? ending.code : 'outcome_unknown';
  const finishedAt = now();
  await trx.updateTable('runs').set({ state: ending.state, error_code: code, finished_at: finishedAt }).where('id', '=', run.id).execute();
  await trx.updateTable('evaluations').set({ state: ending.state, updated_at: finishedAt }).where('id', '=', evaluation.id).execute();
  await endMark(trx, evaluation, { kind: 'not_completed' });
  const calls = await requestCalls(trx, evaluation.organization_id, run.ai_request_id);
  if (ending.state === 'outcome_unknown') {
    const dispatchedAt = run.dispatched_at ?? finishedAt;
    await enqueue(trx, {
      kind: RECONCILE_JOB,
      idempotencyKey: `${RECONCILE_JOB}:${run.id}`,
      organizationId: evaluation.organization_id,
      subjectId: run.id,
      runAfter: jobsRunAfter ?? new Date(dispatchedAt.getTime() + RECONCILE_AFTER_MS),
    });
  }
  await record(trx, {
    organizationId: evaluation.organization_id,
    actor: SYSTEM,
    action: ending.state === 'failed' ? actions.failed : actions.outcomeUnknown,
    object: { type: 'evaluation', id: evaluation.id },
    oldValues: { state: run.state },
    newValues: {
      run_id: run.id,
      number: run.number,
      state: ending.state,
      error_code: code,
      ai_calls: calls.length,
      // A discarded answer (truncated, invalid, another route) is charged too.
      cost_micro_usd: calls.reduce((n, c) => n + (c.costMicroUsd ?? 0), 0),
      reserved_micro_usd: calls.filter((c) => c.status === 'dispatched' || c.status === 'outcome_unknown').reduce((n, c) => n + c.reservedMicroUsd, 0),
    },
  });
}

/**
 * Ends a run that failed while retrieving, for this job's claim only: still `retrieving`, of this
 * job and not frozen yet. A run another claim froze or dispatched meanwhile is not this claim's to
 * end; the job is failed instead (a no-op for a claim that lost its lease), and a claim that still
 * owns it retries, finding the run where the other left it (EVL-D8).
 */
async function endWhileRetrieving(db: EvaluationsDb, organizationId: string, runId: string, job: ClaimedJob, ending: Ending, jobsRunAfter?: Date): Promise<void> {
  const ended = await withTenant(db, organizationId, null, async (trx) => {
    await assertOwner(trx, job);
    const locked = await lockRun(trx, runId);
    if (!locked || TERMINAL.includes(locked.run.state)) return true;
    const frozen = await trx.selectFrom('snapshots').select('id').where('evaluation_id', '=', locked.evaluation.id).executeTakeFirst();
    if (locked.run.state !== 'retrieving' || locked.run.job_id !== job.id || frozen) return false;
    await endRun(trx, locked, ending, jobsRunAfter);
    return true;
  });
  if (!ended) throw new JobError('unavailable', true);
}

/** Ends the run unless it already ended (onFailure): idempotent. */
async function endIfOpen(db: EvaluationsDb, organizationId: string, runId: string, ending: (run: RunRow) => Ending | null, jobsRunAfter?: Date): Promise<void> {
  await withTenant(db, organizationId, null, async (trx) => {
    const locked = await lockRun(trx, runId);
    if (!locked || TERMINAL.includes(locked.run.state)) return;
    const chosen = ending(locked.run);
    if (chosen) await endRun(trx, locked, chosen, jobsRunAfter);
  });
}

type Dispatch = {
  token: string;
  locked: Locked;
  messages: ReturnType<typeof buildMessages>;
  snapshot: NonNullable<Awaited<ReturnType<typeof storedSnapshot>>>;
  pseudonymizer: ReturnType<typeof createPseudonymizer>;
};

export interface RunOptions {
  db: EvaluationsDb;
  ai: Pick<Ai, 'embed' | 'complete'>;
  corpus: CorpusReader;
  /** For tests: when every job the core queues is due (EvaluationsOptions.jobsRunAfter). */
  jobsRunAfter?: Date;
  /** For tests: the day a case counts as submitted on (EvaluationsOptions.submittedOn). */
  submittedOn?: (content: CaseContentV1) => string;
}

/**
 * The jobs of the evaluations core, for their own worker lane (main.ts): an evaluation can hold its
 * worker for minutes, and the library's and the mail's jobs never wait behind it.
 */
export function evaluationJobs({ db, ai, corpus, jobsRunAfter, submittedOn }: RunOptions): { [RUN_JOB]: JobKind; [RECONCILE_JOB]: JobHandler } {
  /** Steps 3 to 7 of the cycle for one claim of the run's job. */
  async function run(job: ClaimedJob, signal: AbortSignal): Promise<void> {
    const organizationId = job.organizationId as string;
    const runId = job.subjectId as string;

    // A reclaimed job whose run is dispatched never calls again (step 7); a finished run is done.
    const start = await withTenant(db, organizationId, null, async (trx): Promise<'done' | 'dispatch' | Prepared> => {
      await assertOwner(trx, job);
      const locked = await lockRun(trx, runId);
      if (!locked || TERMINAL.includes(locked.run.state)) return 'done';
      if (locked.run.state === 'dispatched') {
        await endRun(trx, locked, { state: 'outcome_unknown' }, jobsRunAfter);
        return 'done';
      }
      // Nothing is evaluated, nor paid for, with a list today's rules refuse (one stored under earlier
      // ones): what it leaves in clear is not known. The administration has to correct it (AI-D8).
      if (validatePseudonymTerms(await pseudonymTerms(trx, organizationId)).length > 0) {
        await endRun(trx, locked, { state: 'failed', code: 'pseudonym_terms_invalid' }, jobsRunAfter);
        return 'done';
      }
      const snapshot = await trx.selectFrom('snapshots').select('id').where('evaluation_id', '=', locked.evaluation.id).executeTakeFirst();
      if (snapshot) return 'dispatch';
      if (locked.run.state === 'queued') await setState(trx, locked, 'retrieving');
      const revision = await revisionSnapshot(trx, organizationId, locked.evaluation.revision_id);
      if (!revision) throw new JobError('unavailable', false);
      // The order's submission (rerun refuses another, `stale`): its rules, not a later run's.
      if ((revision.ruleRun?.id ?? null) !== locked.evaluation.rule_run_id) {
        await endRun(trx, locked, { state: 'failed', code: 'submission_changed' }, jobsRunAfter);
        return 'done';
      }
      const prepared = await prepare(trx, corpus, revision);
      if (prepared === 'corpus_unavailable') {
        await endRun(trx, locked, { state: 'failed', code: 'corpus_unavailable' }, jobsRunAfter);
        return 'done';
      }
      return prepared;
    });
    if (start === 'done') return;

    if (start !== 'dispatch') {
      // Step 3: the query vectors, the searches and the context outside this job's transactions, whose
      // hold on its row would stop its heartbeat, then the snapshot in a short one.
      let vectors;
      try {
        vectors = await embedQueries(ai, organizationId, start, signal);
      } catch (error) {
        if (!(error instanceof AiError) || signal.aborted) throw error;
        // Nothing reached the provider, or the query vectors' row was not settled (embeddings are
        // retried, AI-D5): a retry may succeed. Before the dispatch nothing is unknown.
        if (error.code === 'unavailable' || error.code === 'record_failed') throw new JobError('unavailable', true);
        await endWhileRetrieving(db, organizationId, runId, job, { state: 'failed', code: AI_FAILURE[error.code] }, jobsRunAfter);
        return;
      }
      for (let tries = 1; ; tries++) {
        const result = await retrieve(db, { organizationId, prepared: start, vectors, corpus, signal, ...(submittedOn ? { submittedOn } : {}) });
        signal.throwIfAborted();
        if (!result.ok) {
          // A release of another profile since prepare: the queries need other vectors.
          if (result.code === 'corpus_unavailable') throw new JobError('corpus_unavailable', true);
          if (result.code !== 'changed') {
            await endWhileRetrieving(db, organizationId, runId, job, { state: 'failed', code: result.code }, jobsRunAfter);
            return;
          }
        }
        const frozen = !result.ok ? 'changed' : await withTenant(db, organizationId, null, async (trx) => {
          await assertOwner(trx, job);
          const locked = await lockRun(trx, runId);
          if (!locked || TERMINAL.includes(locked.run.state)) return 'done';
          // An earlier claim of this job dispatched it before losing its lease: never left behind (step 7).
          if (locked.run.state === 'dispatched') {
            await endRun(trx, locked, { state: 'outcome_unknown' }, jobsRunAfter);
            return 'done';
          }
          if (locked.run.state !== 'retrieving') return 'done';
          if (await trx.selectFrom('snapshots').select('id').where('evaluation_id', '=', locked.evaluation.id).executeTakeFirst()) return 'frozen';
          if (!(await unchanged(trx, organizationId, corpus, result.retrieved))) return 'changed';
          await freeze(trx, organizationId, locked.evaluation.id, result.retrieved);
          return 'frozen';
        });
        if (frozen === 'done') return;
        if (frozen === 'frozen') break;
        if (tries === MAX_RETRIEVALS) throw new JobError('unavailable', true);
      }
    }

    signal.throwIfAborted();
    // Step 4, the fence: dispatched once, with a token, before anything is sent.
    const dispatch = await withTenant(db, organizationId, null, async (trx): Promise<Dispatch | null> => {
      await assertOwner(trx, job);
      const locked = await lockRun(trx, runId);
      if (!locked || locked.run.job_id !== job.id || TERMINAL.includes(locked.run.state)) return null;
      // An earlier claim of this job got through the fence before losing its lease: its call's outcome
      // is unknown to this one, the owner, which must not let the job succeed with the run dispatched
      // (step 7). With the owner check first, only a claim that owned the job dispatched it.
      if (locked.run.state === 'dispatched') {
        await endRun(trx, locked, { state: 'outcome_unknown' }, jobsRunAfter);
        return null;
      }
      const snapshot = await storedSnapshot(trx, locked.evaluation.id);
      if (!snapshot) throw new JobError('unavailable', true);
      const terms = await pseudonymTerms(trx, organizationId);
      // The snapshot's markers belong to the list it was frozen with, and what they cover to its scheme:
      // under another, a form it left in clear would be sent again. An empty list is no exception: a
      // snapshot of an earlier scheme also lacks facts today's prompt says it has (EVL-D8).
      const frozenWith = snapshot.pseudonymization;
      if (pseudonymTermsSha256(terms) !== frozenWith.termsSha256 || PSEUDONYM_SCHEME_VERSION !== frozenWith.schemeVersion) {
        await endRun(trx, locked, { state: 'failed', code: 'pseudonym_terms_changed' }, jobsRunAfter);
        return null;
      }
      const pseudonymizer = createPseudonymizer(terms);
      const messages = buildMessages({ language: snapshot.language, factsText: snapshot.factsText, rulesText: snapshot.rulesText, documents: snapshot.documents, passages: snapshot.passages });
      if (requestBytes(messages) > MAX_REQUEST_BYTES) {
        await endRun(trx, locked, { state: 'failed', code: 'context_too_large' }, jobsRunAfter);
        return null;
      }
      const token = randomUUID();
      await setState(trx, locked, 'dispatched', { dispatch_token: token, dispatched_at: now(), ...runVersions(), input_sha256: sha256Hex(canonicalJson(messages)) });
      return { token, locked, messages, snapshot, pseudonymizer };
    });
    if (!dispatch) return;

    // The one generation call. The signal is not passed: once dispatched, the fence is the guard,
    // and a late result of an abandoned handler is dropped by the token below.
    const { snapshot, pseudonymizer, token } = dispatch;
    const { evaluation } = dispatch.locked;
    const fenced = (fn: (trx: Trx, locked: Locked) => Promise<void>) =>
      withTenant(db, organizationId, null, async (trx) => {
        const locked = await lockRun(trx, runId);
        if (!locked || locked.run.state !== 'dispatched' || locked.run.dispatch_token !== token) return;
        await fn(trx, locked);
      });
    let completion;
    try {
      completion = await ai.complete({
        organizationId,
        profile: COMPLETION_PROFILE,
        consumer: CONSUMER.run,
        promptVersion: PROMPT_VERSION,
        messages: dispatch.messages,
        output: OUTPUT_FORMAT,
        parse: (value) => parseEvaluationOutput(value, snapshot.language),
        restorer: pseudonymizer.restorer(sentTexts({ factsText: snapshot.factsText, rulesText: snapshot.rulesText, passages: snapshot.passages })),
        requestId: dispatch.locked.run.ai_request_id,
      });
    } catch (error) {
      // Anything else (the database before reserving) leaves the run dispatched: the next claim ends it unknown.
      if (!(error instanceof AiError)) throw error;
      const code = AI_FAILURE[error.code];
      await fenced((trx, locked) => endRun(trx, locked, code === 'outcome_unknown' ? { state: 'outcome_unknown' } : { state: 'failed', code }, jobsRunAfter));
      return;
    }

    // Step 5: verified and written only while the run is still dispatched under this token.
    const output = completion.value;
    await fenced(async (trx, locked) => {
      let verification;
      try {
        verification = applyVerification({ output, written: completion.written }, snapshot.passages, snapshot.failedRules, snapshot.language);
      } catch (error) {
        if (!(error instanceof EvaluationOutputError)) throw error;
        await endRun(trx, locked, { state: 'failed', code: error.code }, jobsRunAfter);
        return;
      }
      const outputSha256 = sha256Hex(canonicalJson(output));
      const finishedAt = now();
      // First the run, completed: its findings and their citations are admitted only in the
      // transaction that completed it (the migration's admit triggers).
      await trx
        .updateTable('runs')
        .set({
          state: 'completed',
          finished_at: finishedAt,
          output: JSON.stringify(output),
          output_sha256: outputSha256,
          sections: JSON.stringify(verification.sections),
          counts: JSON.stringify(verification.counts),
        })
        .where('id', '=', runId)
        .execute();
      const passageId = new Map(snapshot.passages.map((p) => [p.handle, p.id]));
      const findings = verification.findings.map((f) => ({ id: randomUUID(), f }));
      if (findings.length > 0) {
        await trx
          .insertInto('findings')
          .values(
            findings.map(({ id, f }) => ({
              id,
              organization_id: organizationId,
              run_id: runId,
              ordinal: f.ordinal,
              origin: f.origin,
              section: f.section,
              kind: f.kind,
              severity: f.severity,
              statement: f.statement,
              message_key: f.messageKey,
              params: f.params && JSON.stringify(f.params),
              support: f.support,
              downgraded: f.downgraded,
              rule_id: f.ruleRef?.ruleId ?? null,
              rule_target: f.ruleRef?.target ?? null,
              ai_generated: f.aiGenerated,
              claim_id: f.claimId,
            })),
          )
          .execute();
      }
      const citations = findings.flatMap(({ id, f }) =>
        f.citations.map((c, i) => ({
          id: randomUUID(),
          organization_id: organizationId,
          finding_id: id,
          ordinal: i + 1,
          passage_handle: c.ref,
          passage_id: passageId.get(c.ref) ?? null,
          quote: c.quote,
          verified: c.verified,
          match_start: c.match?.start ?? null,
          match_end: c.match?.end ?? null,
        })),
      );
      if (citations.length > 0) await trx.insertInto('citations').values(citations).execute();
      await trx.updateTable('evaluations').set({ state: 'completed', updated_at: finishedAt }).where('id', '=', evaluation.id).execute();
      await endMark(trx, evaluation, { kind: 'completed', evaluationId: evaluation.id });
      const calls = await requestCalls(trx, organizationId, locked.run.ai_request_id);
      const counts: RunCounts = verification.counts;
      await record(trx, {
        organizationId,
        actor: SYSTEM,
        action: actions.completed,
        object: { type: 'evaluation', id: evaluation.id },
        oldValues: { state: 'dispatched' },
        newValues: {
          run_id: runId,
          number: locked.run.number,
          state: 'completed',
          output_sha256: outputSha256,
          claims: counts.claims,
          citations: counts.citations,
          verified_citations: counts.verifiedCitations,
          downgraded_claims: counts.downgradedClaims,
          rule_findings: counts.ruleFindings,
          ai_call_id: completion.callId,
          cost_micro_usd: calls.reduce((n, c) => n + (c.costMicroUsd ?? 0), 0),
        },
      });
    });
  }

  return {
    [RUN_JOB]: {
      run,
      // Every job that ends without succeeding: a run dispatched by it ends unknown (step 7), any
      // other failed with the job's code (`lease_expired` for a last lease that ran out).
      async onFailure(job: FailedJob) {
        if (!job.organizationId || !job.subjectId) return;
        await endIfOpen(db, job.organizationId, job.subjectId, (r) => (r.state === 'dispatched' ? { state: 'outcome_unknown' } : { state: 'failed', code: runCodeOf(job.code) }), jobsRunAfter);
      },
    },
    // Step 8: the attempts of the run's request still dispatched settle as outcome_unknown; their
    // reservation keeps counting (AI-D4). Only attempts that can no longer be in flight.
    async [RECONCILE_JOB](job: ClaimedJob) {
      if (!job.organizationId || !job.subjectId) return;
      const organizationId = job.organizationId;
      await withTenant(db, organizationId, null, async (trx) => {
        const run = await trx.selectFrom('runs').select('ai_request_id').where('id', '=', job.subjectId as string).executeTakeFirst();
        if (run) await abandonDispatched(trx, organizationId, run.ai_request_id, new Date(now().getTime() - ATTEMPT_IN_FLIGHT_MS));
      });
    },
  };
}