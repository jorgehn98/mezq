import type { RuleResult } from '@mezq/contracts/cases';
import type { Kysely, Selectable, Transaction } from 'kysely';
import type { DB as EvaluationsDB, Passages, Runs, Snapshots } from '../../kernel/db/types/evaluations.ts';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { UUID } from './actions.ts';
import type { ContextPassage } from './context.ts';
import { CITATION_COLUMNS, FINDING_COLUMNS, resultSha256, type CitationRow, type FindingRow } from './result.ts';
import { snapshotSha256 } from './snapshot.ts';

// Whether a completed evaluation is still what its hashes say (EVL-D12). A QA review's record signs
// the hashes of the run's output, of its result and of the snapshot; people read rows, and a change
// made behind the triggers, or by a restore, would show another text beside valid signatures. The rows
// are compared with their hashes and nothing else: no quote is verified or read again.

const hashOf = (value: unknown) => sha256Hex(canonicalJson(value));

/** What of a completed run does not match its two hashes, or null. A run completed before its result had one cannot be checked. */
export function runProblem(run: Pick<Selectable<Runs>, 'output' | 'output_sha256' | 'sections' | 'result_sha256'>, findings: readonly FindingRow[], citations: readonly CitationRow[]): string | null {
  if (run.output === null || hashOf(run.output) !== run.output_sha256) return 'its output does not match its hash';
  if (run.result_sha256 === null) return 'its result has no hash: it was completed before results had one';
  return resultSha256({ sections: run.sections, findings, citations }) === run.result_sha256 ? null : 'its findings, citations or sections do not match their hash';
}

/**
 * How a completed evaluation of the organization departs from its hashes, or null when it does not:
 * its current run's output and result (runProblem), its failed rules against `ruleResults`, the
 * results of the rule run it names (whatever their ruleset, whose code may be gone), and, with
 * `snapshot`, the snapshot's own hash, recomputed from its row and every passage. The answer names what
 * does not match, never a text. Read in the caller's transaction.
 */
export async function evaluationProblem<DB>(trx: Transaction<DB>, organizationId: string, evaluationId: string, options: { snapshot: boolean; ruleResults: readonly RuleResult[] }): Promise<string | null> {
  try {
    return await problemOf(trx, organizationId, evaluationId, options);
  } catch (error) {
    // A stored value no hash can cover (canonicalJson): only a change outside this core writes one.
    if (error instanceof TypeError) return 'it holds a value its hash cannot cover';
    throw error;
  }
}

async function problemOf<DB>(trx: Transaction<DB>, organizationId: string, evaluationId: string, options: { snapshot: boolean; ruleResults: readonly RuleResult[] }): Promise<string | null> {
  if (!UUID.test(evaluationId)) return 'it is not there';
  const db = (trx as unknown as Kysely<EvaluationsDB>).withoutPlugins().withSchema('evaluations');
  const evaluation = await db.selectFrom('evaluations').selectAll().where('organization_id', '=', organizationId).where('id', '=', evaluationId).executeTakeFirst();
  const snapshot = await db.selectFrom('snapshots').selectAll().where('organization_id', '=', organizationId).where('evaluation_id', '=', evaluationId).executeTakeFirst();
  if (!evaluation || !snapshot) return 'it is not there';
  const run = await db.selectFrom('runs').select(['output', 'output_sha256', 'sections', 'result_sha256']).where('organization_id', '=', organizationId).where('id', '=', evaluation.current_run_id).executeTakeFirstOrThrow();
  const findings = await db.selectFrom('findings').select([...FINDING_COLUMNS]).where('organization_id', '=', organizationId).where('run_id', '=', evaluation.current_run_id).execute();
  const citations = findings.length === 0 ? [] : await db.selectFrom('citations').select([...CITATION_COLUMNS]).where('organization_id', '=', organizationId).where('finding_id', 'in', findings.map((f) => f.id)).execute();
  const problem = runProblem(run, findings, citations);
  if (problem !== null) return problem;
  if (hashOf(snapshot.failed_rules) !== hashOf(options.ruleResults.filter((r) => r.outcome === 'failed'))) return 'its failed rules are not the ones of its rule run';
  if (!options.snapshot) return null;
  const passages = await db.selectFrom('passages').selectAll().where('organization_id', '=', organizationId).where('snapshot_id', '=', snapshot.id).orderBy('handle').execute();
  if (!snapshotStands(evaluation, snapshot, passages)) return 'its snapshot does not match its hash';
  // The snapshot's hash covers each passage by its handle, and the result's names both: here they are the same one.
  const handleOf = new Map(passages.map((p) => [p.id, p.handle]));
  return citations.some((c) => c.passage_id !== null && handleOf.get(c.passage_id) !== c.passage_handle) ? 'a citation names another passage' : null;
}

type EvaluationRow = { id: string; case_id: string; revision_id: string; revision_sha256: string; rule_run_id: string | null; ruleset_version: string | null; ruleset_sha256: string | null };

/** Whether a snapshot's row and passages still give its hash (snapshotSha256), each passage's own hash of its text included. */
function snapshotStands(evaluation: EvaluationRow, s: Selectable<Snapshots>, passages: readonly Selectable<Passages>[]): boolean {
  if (passages.some((p) => sha256Hex(p.content) !== p.content_sha256 || sha256Hex(p.sent) !== p.sent_sha256)) return false;
  const { rule_run_id: runId, ruleset_version: version, ruleset_sha256: sha256 } = evaluation;
  return (
    snapshotSha256({
      evaluationId: evaluation.id,
      revision: { caseId: evaluation.case_id, revisionId: evaluation.revision_id, contentSha256: evaluation.revision_sha256 },
      ruleset: runId === null || version === null || sha256 === null ? null : { runId, version, sha256 },
      failedRules: s.failed_rules,
      corpusRelease: { id: s.corpus_release_id, number: s.corpus_release_number, manifestSha256: s.corpus_manifest_sha256, embeddingProfile: s.corpus_embedding_profile },
      libraryEmbeddingProfile: s.library_embedding_profile,
      retrieval: { version: s.retrieval_version, params: s.retrieval_params },
      sources: s.sources,
      queries: s.queries,
      embeddingCallIds: s.embedding_call_ids,
      pseudonymization: s.pseudonymization,
      language: s.language,
      factsText: s.facts_sent,
      rulesText: s.rules_sent,
      contextTruncated: s.context_truncated,
      partialDocuments: s.partial_documents,
      omittedDocuments: s.omitted_documents,
      inputSha256: s.input_sha256,
      tokens: s.tokens,
      requestBytes: s.request_bytes,
      frozenAt: s.frozen_at,
      passages: passages.map((p) => ({
        handle: p.handle,
        kind: p.kind as ContextPassage['kind'],
        path: p.path,
        role: p.role as ContextPassage['role'],
        sourceId: p.source_id,
        chunkId: p.chunk_id,
        ordinal: p.ordinal,
        content: p.content,
        sent: p.sent,
        sectionPath: p.section_path,
        pageStart: p.page_start,
        pageEnd: p.page_end,
        pageLabelStart: p.page_label_start,
        pageLabelEnd: p.page_label_end,
        paragraphStart: p.paragraph_start,
        paragraphEnd: p.paragraph_end,
        charStart: p.char_start,
        charEnd: p.char_end,
        corpus: p.corpus as unknown as ContextPassage['corpus'],
        provenance: p.provenance as unknown as ContextPassage['provenance'],
        tokens: p.tokens,
      })),
    }) === s.snapshot_sha256
  );
}
