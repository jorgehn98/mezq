import { randomUUID } from 'node:crypto';
import type { EvaluationOutputV1, RunCounts, SectionView } from '@mezq/contracts/evaluations';
import pg from 'pg';
import type { DB as EvaluationsDB } from '../../kernel/db/types/evaluations.ts';
import { schemaDb } from '../../kernel/db.ts';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { now } from '../../kernel/clock.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { PROFILES, profileHash } from '../ai/index.ts';
import { beginEvaluation, endEvaluation } from '../cases/index.ts';
import { COMPLETION_PROFILE } from './actions.ts';
import { OUTPUT_SCHEMA_SHA256, OUTPUT_SCHEMA_VERSION } from './output.ts';
import { PROMPT_SHA256, PROMPT_VERSION } from './prompt.ts';
import { RETRIEVAL_VERSION } from './queries.ts';
import { RETRIEVAL_PARAMS } from './snapshot.ts';

// For the end-to-end tests of the evaluation tab (T23): a finished evaluation of a submitted case
// without the model, the worker or the corpus. It goes through the case's channels as the core does
// (beginEvaluation marks the case, endEvaluation ends it) and writes the evaluation's rows in the
// organization's scope as mezq_app. Synthetic: one passage, the case's title, cited once verified.

export type SeededState = 'completed' | 'failed' | 'outcome_unknown';

/**
 * Seeds one evaluation of the case's submitted revision in `state`, requested by `userId` (who must
 * be allowed to write the case, CAS-D8): a completed one has a finding of the model on the case's
 * title with a verified citation, and leaves the case `evaluated`; a failed one (`unavailable`) or
 * an unknown one leave it as it was. Returns the evaluation's and run's ids.
 */
export async function seedEvaluation(
  appUrl: string,
  input: { organizationId: string; caseId: string; revisionId: string; userId: string; state: SeededState },
): Promise<{ evaluationId: string; runId: string }> {
  const pool = new pg.Pool({ connectionString: appUrl, max: 1 });
  try {
    const db = schemaDb<EvaluationsDB>(pool, 'evaluations');
    return await withTenant(db, input.organizationId, input.userId, async (trx) => {
      const start = await beginEvaluation(trx, input.organizationId, input.caseId, input.revisionId, input.userId);
      if (typeof start === 'string') throw new Error(`the case cannot be evaluated: ${start}`);
      const evaluationId = randomUUID();
      const runId = randomUUID();
      const snapshotId = randomUUID();
      const passageId = randomUUID();
      const language = start.content.header.language;
      const title = start.content.header.title ?? 'Synthetic deviation title for the tests';
      const finishedAt = now();
      const completed = input.state === 'completed';
      await trx
        .insertInto('evaluations')
        .values({
          id: evaluationId,
          organization_id: input.organizationId,
          case_id: input.caseId,
          revision_id: input.revisionId,
          revision_sha256: start.contentSha256,
          rule_run_id: start.ruleRun?.id ?? null,
          ruleset_version: start.ruleRun?.rulesetVersion ?? null,
          ruleset_sha256: start.ruleRun?.rulesetSha256 ?? null,
          language,
          idempotency_key: `seed-${evaluationId}`,
          requested_by: input.userId,
          reason: start.previouslyEvaluated ? 'Seeded again for the tests' : null,
          state: input.state,
          current_run_id: runId,
        })
        .execute();
      const claim = { id: 'c01', kind: 'observation' as const, severity: 'low' as const, statement: 'Seeded claim for the tests', citations: [{ ref: 'P001', quote: title }], ruleRef: null };
      const output: EvaluationOutputV1 = {
        language,
        sections: {
          classification: { status: 'assessed', proposed: null, claims: [claim] },
          impact: { status: 'insufficient_evidence', claims: [] },
          missingEvidence: { claims: [] },
          contradictions: { claims: [] },
          rootCause: { status: 'insufficient_evidence', strength: null, claims: [] },
          capa: { status: 'insufficient_evidence', adequacy: null, claims: [] },
          effectiveness: { status: 'insufficient_evidence', claims: [] },
          recommendation: { status: 'insufficient_evidence', proposal: null, claims: [] },
        },
        questions: [],
      };
      const sections: SectionView[] = [{ section: 'classification', status: 'assessed', value: null }];
      const counts: RunCounts = { claims: 1, citations: 1, verifiedCitations: 1, downgradedClaims: 0, ruleFindings: 0 };
      await trx
        .insertInto('runs')
        .values({
          id: runId,
          organization_id: input.organizationId,
          evaluation_id: evaluationId,
          number: 1,
          state: input.state,
          requested_by: input.userId,
          job_id: randomUUID(),
          ai_request_id: randomUUID(),
          dispatch_token: randomUUID(),
          profile_id: COMPLETION_PROFILE,
          profile_hash: profileHash(PROFILES[COMPLETION_PROFILE]),
          prompt_version: PROMPT_VERSION,
          prompt_sha256: PROMPT_SHA256,
          output_schema_version: OUTPUT_SCHEMA_VERSION,
          output_schema_sha256: OUTPUT_SCHEMA_SHA256,
          input_sha256: sha256Hex('seed'),
          dispatched_at: finishedAt,
          finished_at: finishedAt,
          error_code: input.state === 'failed' ? 'unavailable' : input.state === 'outcome_unknown' ? 'outcome_unknown' : null,
          output: completed ? JSON.stringify(output) : null,
          output_sha256: completed ? sha256Hex(canonicalJson(output)) : null,
          sections: completed ? JSON.stringify(sections) : null,
          counts: completed ? JSON.stringify(counts) : null,
        })
        .execute();
      await trx
        .insertInto('snapshots')
        .values({
          id: snapshotId,
          organization_id: input.organizationId,
          evaluation_id: evaluationId,
          frozen_at: finishedAt,
          failed_rules: '[]',
          corpus_release_id: randomUUID(),
          corpus_release_number: 1,
          corpus_manifest_sha256: sha256Hex('seed-release'),
          corpus_embedding_profile: 'embedding-titan-v2-1024',
          library_embedding_profile: 'embedding-titan-v2-1024',
          retrieval_version: RETRIEVAL_VERSION,
          retrieval_params: JSON.stringify(RETRIEVAL_PARAMS),
          sources: JSON.stringify({ documents: [], sops: [] }),
          queries: '[]',
          embedding_call_ids: [],
          pseudonymization: JSON.stringify({ enabled: false, termCount: 0, termsSha256: sha256Hex('[]'), schemeVersion: 'pseudonym-1' }),
          language,
          facts_sent: '{}',
          rules_sent: '',
          context_truncated: false,
          partial_documents: [],
          omitted_documents: [],
          tokens: '{}',
          request_bytes: 1,
          input_sha256: sha256Hex('seed'),
          snapshot_sha256: sha256Hex(`seed-${evaluationId}`),
        })
        .execute();
      await trx
        .insertInto('passages')
        .values({
          id: passageId,
          organization_id: input.organizationId,
          snapshot_id: snapshotId,
          handle: 'P001',
          kind: 'case_field',
          path: 'header.title',
          ordinal: 0,
          section_path: [],
          content: title,
          content_sha256: sha256Hex(title),
          sent: title,
          sent_sha256: sha256Hex(title),
          provenance: '[]',
          tokens: Math.ceil(title.length / 4),
        })
        .execute();
      if (completed) {
        const findingId = randomUUID();
        await trx
          .insertInto('findings')
          .values({ id: findingId, organization_id: input.organizationId, run_id: runId, ordinal: 1, origin: 'model', section: 'classification', kind: 'observation', severity: 'low', statement: claim.statement, support: 'supported', downgraded: false, ai_generated: true, claim_id: 'c01' })
          .execute();
        await trx
          .insertInto('citations')
          .values({ id: randomUUID(), organization_id: input.organizationId, finding_id: findingId, ordinal: 1, passage_handle: 'P001', passage_id: passageId, quote: title, verified: true, match_start: 0, match_end: title.length })
          .execute();
      }
      await endEvaluation(trx, input.organizationId, input.caseId, input.revisionId, completed ? { kind: 'completed', evaluationId } : { kind: 'not_completed' });
      return { evaluationId, runId };
    });
  } finally {
    await pool.end();
  }
}
/**
 * Holds the evaluations' worker lane of the local stack until `release()`: a session advisory lock
 * that evaluations.db.test.ts and the evals harness (evals/run.ts) take for as long as their workers
 * run. Each worker completes the run jobs of other organizations without running them (they are
 * left by earlier runs), so two of them at once would complete each other's jobs.
 */
export async function holdRunLane(url: string): Promise<{ release: () => Promise<void> }> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("select pg_advisory_lock(hashtextextended('mezq.tests.evaluations.run-lane', 0))");
  } catch (error) {
    await client.end();
    throw error;
  }
  return { release: () => client.end() };
}
