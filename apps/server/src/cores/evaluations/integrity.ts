import type { RuleResult } from '@mezq/contracts/cases';
import { OUTPUT_SECTIONS, SECTION_OF_OUTPUT, type EvaluationOutputV1, type SectionView } from '@mezq/contracts/evaluations';
import type { Kysely, Selectable, Transaction } from 'kysely';
import type { Citations, DB as EvaluationsDB, Findings, Passages, Runs, Snapshots } from '../../kernel/db/types/evaluations.ts';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { UUID } from './actions.ts';
import type { ContextPassage } from './context.ts';
import { snapshotSha256 } from './snapshot.ts';
import { RULE_SECTION, sectionAfter } from './verify.ts';

// Whether a completed evaluation is still what its hashes say (EVL-D12). A QA review's record signs
// the hash of the run's output and of the snapshot, and people read the findings, citations and
// sections derived from them, which are rows of their own: a change made behind the triggers, or by a
// restore, would show another text beside valid signatures. Nothing here verifies a citation again:
// the rule may change (it is not versioned) and the terms its markers stand for are not kept.

type FindingRow = Pick<Selectable<Findings>, 'id' | 'ordinal' | 'origin' | 'section' | 'kind' | 'severity' | 'statement' | 'message_key' | 'params' | 'support' | 'downgraded' | 'rule_id' | 'rule_target' | 'ai_generated' | 'claim_id'>;
type CitationRow = Pick<Selectable<Citations>, 'finding_id' | 'ordinal' | 'passage_handle' | 'passage_id' | 'quote' | 'verified' | 'match_start' | 'match_end'>;
type PassageRow = Pick<Selectable<Passages>, 'id' | 'handle' | 'content'>;

export type StoredEvaluation = {
  run: Pick<Selectable<Runs>, 'output' | 'output_sha256' | 'sections'>;
  failedRules: readonly RuleResult[];
  /** The organization's terms were replaced in what the model read: a verified quote may then not be in clear in its passage. */
  pseudonymized: boolean;
  findings: readonly FindingRow[];
  citations: readonly CitationRow[];
  /** The passages the citations name, of this evaluation's snapshot. */
  passages: readonly PassageRow[];
};

const same = (a: unknown, b: unknown) => canonicalJson((a ?? null)) === canonicalJson((b ?? null));
/** Letters and figures only, whatever their form: how a quote and the stretch it matched are compared, without the rule that found it. */
const bare = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * What of a completed run's rows does not come from its output and the snapshot's failed rules, or
 * null when all does: the output's hash; one finding per failed rule and per claim, in order, with its
 * text, section, type and severity; each claim's citations, in order, and the passage each names; a
 * claim downgraded exactly when no citation of it is verified; a verified quote on the text it
 * points at; and the sections as abstention leaves them. Names ids and positions, never a text.
 */
export function outputProblem({ run, failedRules, pseudonymized, findings, citations, passages }: StoredEvaluation): string | null {
  if (run.output === null || sha256Hex(canonicalJson(run.output)) !== run.output_sha256) return 'its output does not match its hash';
  const output = run.output as unknown as EvaluationOutputV1;
  const claims = OUTPUT_SECTIONS.flatMap((key) => output.sections[key].claims.map((claim) => ({ key, claim })));
  const expected = [
    ...failedRules
      .filter((r) => r.outcome === 'failed')
      .map((r) => ({ origin: 'rule', section: RULE_SECTION[r.ruleId], kind: r.findingType, severity: r.severity, statement: null as string | null, message_key: r.messageKey, params: r.params, rule_id: r.ruleId, rule_target: r.target, ai_generated: false, claim_id: null as string | null })),
    ...claims.map(({ key, claim }, i) => ({ origin: 'model', section: SECTION_OF_OUTPUT[key], kind: claim.kind, severity: claim.severity, statement: claim.statement, message_key: null, params: null, rule_id: claim.ruleRef, rule_target: null, ai_generated: true, claim_id: `c${String(i + 1).padStart(2, '0')}` })),
  ];
  const rows = [...findings].sort((a, b) => a.ordinal - b.ordinal);
  if (rows.length !== expected.length) return 'its findings are not the ones of its output';
  const passageOf = new Map(passages.map((p) => [p.id, p]));
  const supported = new Map<string, number>();
  const rules = expected.length - claims.length;
  for (const [i, row] of rows.entries()) {
    const { id, ordinal, support, downgraded, ...said } = row;
    if (ordinal !== i + 1 || !same(said, expected[i])) return `finding ${id} is not the one of its output`;
    const cited = citations.filter((c) => c.finding_id === id).sort((a, b) => a.ordinal - b.ordinal);
    const claim = i < rules ? undefined : claims[i - rules];
    if (!same(cited.map((c) => [c.ordinal, c.passage_handle, c.quote]), (claim?.claim.citations ?? []).map((c, j) => [j + 1, c.ref, c.quote]))) return `the citations of finding ${id} are not the ones of its output`;
    for (const c of cited) {
      const passage = c.passage_id === null ? undefined : passageOf.get(c.passage_id);
      if (c.passage_id === null ? c.verified : passage?.handle !== c.passage_handle) return `a citation of finding ${id} names another passage`;
      const [start, end] = [c.match_start, c.match_end];
      if (start === null || end === null ? c.verified && !pseudonymized : !c.verified || bare((passage as PassageRow).content.slice(start, end)) !== bare(c.quote)) return `a citation of finding ${id} is not where it says`;
    }
    const stands = claim === undefined || cited.some((c) => c.verified);
    if (downgraded === stands || support !== (stands ? 'supported' : 'insufficient_evidence')) return `finding ${id} does not say whether it stands on a verified citation`;
    if (claim && stands) supported.set(claim.key, (supported.get(claim.key) ?? 0) + 1);
  }
  const sections: SectionView[] = OUTPUT_SECTIONS.map((key) => sectionAfter(output, key, supported.get(key) ?? 0));
  return same(run.sections, sections) ? null : 'its sections are not the ones of its output';
}

/**
 * How a completed evaluation of the organization departs from its hashes, or null when it does not:
 * its current run's rows (outputProblem) and, with `snapshot`, the snapshot's own hash, recomputed
 * from its row and every passage. Read in the caller's transaction.
 */
export async function evaluationProblem<DB>(trx: Transaction<DB>, organizationId: string, evaluationId: string, options: { snapshot: boolean }): Promise<string | null> {
  try {
    return await problemOf(trx, organizationId, evaluationId, options);
  } catch (error) {
    // A stored value no hash can cover (canonicalJson): only a change outside this core writes one.
    if (error instanceof TypeError) return 'it holds a value its hash cannot cover';
    throw error;
  }
}

async function problemOf<DB>(trx: Transaction<DB>, organizationId: string, evaluationId: string, options: { snapshot: boolean }): Promise<string | null> {
  if (!UUID.test(evaluationId)) return 'it is not there';
  const db = (trx as unknown as Kysely<EvaluationsDB>).withoutPlugins().withSchema('evaluations');
  const evaluation = await db.selectFrom('evaluations').selectAll().where('organization_id', '=', organizationId).where('id', '=', evaluationId).executeTakeFirst();
  const snapshot = await db.selectFrom('snapshots').selectAll().where('organization_id', '=', organizationId).where('evaluation_id', '=', evaluationId).executeTakeFirst();
  if (!evaluation || !snapshot) return 'it is not there';
  const run = await db.selectFrom('runs').select(['output', 'output_sha256', 'sections']).where('organization_id', '=', organizationId).where('id', '=', evaluation.current_run_id).executeTakeFirstOrThrow();
  const findings = await db
    .selectFrom('findings')
    .select(['id', 'ordinal', 'origin', 'section', 'kind', 'severity', 'statement', 'message_key', 'params', 'support', 'downgraded', 'rule_id', 'rule_target', 'ai_generated', 'claim_id'])
    .where('organization_id', '=', organizationId)
    .where('run_id', '=', evaluation.current_run_id)
    .execute();
  const citations =
    findings.length === 0
      ? []
      : await db
          .selectFrom('citations')
          .select(['finding_id', 'ordinal', 'passage_handle', 'passage_id', 'quote', 'verified', 'match_start', 'match_end'])
          .where('organization_id', '=', organizationId)
          .where('finding_id', 'in', findings.map((f) => f.id))
          .execute();
  const cited = [...new Set(citations.flatMap((c) => (c.passage_id === null ? [] : [c.passage_id])))];
  let passages = db.selectFrom('passages').selectAll().where('organization_id', '=', organizationId).where('snapshot_id', '=', snapshot.id);
  if (!options.snapshot) passages = passages.where('id', 'in', cited);
  const passageRows = !options.snapshot && cited.length === 0 ? [] : await passages.orderBy('handle').execute();
  if (options.snapshot && !snapshotStands(evaluation, snapshot, passageRows)) return 'its snapshot does not match its hash';
  return outputProblem({
    run,
    failedRules: snapshot.failed_rules as unknown as RuleResult[],
    pseudonymized: (snapshot.pseudonymization as { enabled?: unknown }).enabled === true,
    findings,
    citations,
    passages: passageRows,
  });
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
