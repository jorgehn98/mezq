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
// organization's scope as mezq_app. Synthetic: two passages (the case's title and its event's
// description), and in a completed one a rule's finding, a claim of the model cited once verified on
// part of the description, and a claim whose only citation is not in the text (downgraded).

export type SeededState = 'completed' | 'failed' | 'outcome_unknown';

/** What a completed seed says, in the case's language. Data of the model, not interface text. */
const SEEDED = {
  es: {
    supported: 'La descripción del suceso sitúa el defecto antes de la liberación del lote.',
    downgraded: 'El impacto en otros lotes no está descartado.',
    unverifiedQuote: 'El cabezal se cambió en todos los equipos de la planta.',
    question: '¿Se revisaron los lotes fabricados con el mismo cabezal?',
    description: 'En el control en proceso se ven cajas con el número de lote impreso de forma ilegible. Las cajas no han salido de la línea.',
  },
  en: {
    supported: 'The event description places the defect before the batch was released.',
    downgraded: 'The impact on other batches is not ruled out.',
    unverifiedQuote: 'The print head was replaced on every line of the site.',
    question: 'Were the batches printed with the same head reviewed?',
    description: 'During the in-process check some cartons show an illegible batch number. The cartons have not left the line.',
  },
} as const;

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
      const text = SEEDED[language];
      const title = start.content.header.title ?? 'Synthetic deviation title for the tests';
      const description = start.content.event.description ?? text.description;
      // The cited phrase: the description's first sentence, so the highlight is part of the passage.
      const quote = description.split('. ')[0] as string;
      const descriptionId = randomUUID();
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
      const claim = { id: 'c01', kind: 'observation' as const, severity: 'low' as const, statement: text.supported, citations: [{ ref: 'P002', quote }], ruleRef: null };
      const weak = { id: 'c02', kind: 'risk' as const, severity: 'medium' as const, statement: text.downgraded, citations: [{ ref: 'P002', quote: text.unverifiedQuote }], ruleRef: null };
      const output: EvaluationOutputV1 = {
        language,
        sections: {
          classification: { status: 'assessed', proposed: 'minor', claims: [claim] },
          impact: { status: 'assessed', claims: [weak] },
          missingEvidence: { claims: [] },
          contradictions: { claims: [] },
          rootCause: { status: 'insufficient_evidence', strength: null, claims: [] },
          capa: { status: 'insufficient_evidence', adequacy: null, claims: [] },
          effectiveness: { status: 'insufficient_evidence', claims: [] },
          recommendation: { status: 'insufficient_evidence', proposal: null, claims: [] },
        },
        questions: [text.question],
      };
      // As verification leaves them (EVL-D5): impact had no verified citation, so it is insufficient.
      const sections: SectionView[] = [
        { section: 'classification', status: 'assessed', value: 'minor' },
        { section: 'impact', status: 'insufficient_evidence', value: null },
        { section: 'missing_evidence', status: null, value: null },
        { section: 'contradictions', status: null, value: null },
        { section: 'root_cause', status: 'insufficient_evidence', value: null },
        { section: 'capa', status: 'insufficient_evidence', value: null },
        { section: 'effectiveness', status: 'insufficient_evidence', value: null },
        { section: 'recommendation', status: 'insufficient_evidence', value: null },
      ];
      const counts: RunCounts = { claims: 2, citations: 2, verifiedCitations: 1, downgradedClaims: 1, ruleFindings: 1 };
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
      await trx
        .insertInto('passages')
        .values({
          id: descriptionId,
          organization_id: input.organizationId,
          snapshot_id: snapshotId,
          handle: 'P002',
          kind: 'case_field',
          path: 'event.description',
          ordinal: 0,
          section_path: [],
          content: description,
          content_sha256: sha256Hex(description),
          sent: description,
          sent_sha256: sha256Hex(description),
          provenance: '[]',
          tokens: Math.ceil(description.length / 4),
        })
        .execute();
      if (completed) {
        const [rule, supported, downgraded] = [randomUUID(), randomUUID(), randomUUID()];
        const base = { organization_id: input.organizationId, run_id: runId };
        await trx
          .insertInto('findings')
          .values([
            // A rule's finding comes first, with its catalog key and no statement (EVL-D5).
            { ...base, id: rule, ordinal: 1, origin: 'rule', section: 'effectiveness', kind: 'gap', severity: 'medium', statement: null, message_key: 'cases.rules.capa_effectiveness.failed', params: '{}', rule_id: 'capa_effectiveness', rule_target: null, support: 'supported', downgraded: false, ai_generated: false, claim_id: null },
            { ...base, id: supported, ordinal: 2, origin: 'model', section: 'classification', kind: 'observation', severity: 'low', statement: claim.statement, support: 'supported', downgraded: false, ai_generated: true, claim_id: 'c01' },
            { ...base, id: downgraded, ordinal: 3, origin: 'model', section: 'impact', kind: 'risk', severity: 'medium', statement: weak.statement, support: 'insufficient_evidence', downgraded: true, ai_generated: true, claim_id: 'c02' },
          ])
          .execute();
        const at = description.indexOf(quote);
        await trx
          .insertInto('citations')
          .values([
            { id: randomUUID(), organization_id: input.organizationId, finding_id: supported, ordinal: 1, passage_handle: 'P002', passage_id: descriptionId, quote, verified: true, match_start: at, match_end: at + quote.length },
            { id: randomUUID(), organization_id: input.organizationId, finding_id: downgraded, ordinal: 1, passage_handle: 'P002', passage_id: descriptionId, quote: weak.citations[0]?.quote ?? '', verified: false, match_start: null, match_end: null },
          ])
          .execute();
      }
      await endEvaluation(trx, input.organizationId, input.caseId, input.revisionId, completed ? { kind: 'completed', evaluationId } : { kind: 'not_completed' });
      return { evaluationId, runId };
    });
  } finally {
    await pool.end();
  }
}