import { randomUUID } from 'node:crypto';
import { RULE_META, type RuleResult } from '@mezq/contracts/cases';
import type { EvaluationErrorCode, EvaluationOutputV1, RunCounts, SectionView } from '@mezq/contracts/evaluations';
import pg from 'pg';
import type { DB as EvaluationsDB } from '../../kernel/db/types/evaluations.ts';
import { schemaDb } from '../../kernel/db.ts';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { now } from '../../kernel/clock.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { urls } from '../../kernel/testing/db.ts';
import { PROFILES, profileHash, PSEUDONYM_SCHEME_VERSION } from '../ai/index.ts';
import { beginEvaluation, endEvaluation } from '../cases/index.ts';
import { currentSops } from '../documents/index.ts';
import { COMPLETION_PROFILE } from './actions.ts';
import { OUTPUT_SCHEMA_SHA256, OUTPUT_SCHEMA_VERSION } from './output.ts';
import { PROMPT_SHA256, PROMPT_VERSION } from './prompt.ts';
import { RETRIEVAL_VERSION } from './queries.ts';
import type { ContextPassage } from './context.ts';
import { RETRIEVAL_PARAMS, writeSnapshot } from './snapshot.ts';

// For the end-to-end tests of the evaluation tab (T23): a finished evaluation of a submitted case
// without the model, the worker or the corpus. It goes through the case's channels as the core does
// (beginEvaluation marks the case, endEvaluation ends it) and writes the evaluation's rows in the
// organization's scope as mezq_app. Synthetic passages: the case's title and its event's description,
// a chunk of its first linked document, one of a current SOP when the organization has one, and one
// of ICH Q9 with its attribution. A completed one has a rule's finding, claims of the model cited
// verified on part of the description, the document, the SOP and the corpus, and a claim whose only
// citation is not in the text (downgraded).

export type SeededState = 'completed' | 'failed' | 'outcome_unknown';

/** What a completed seed says, in the case's language. Data of the model and the sources, not interface text. */
const SEEDED = {
  es: {
    supported: 'La descripción del suceso sitúa el defecto antes de la liberación del lote.',
    downgraded: 'El impacto en otros lotes no está descartado.',
    unverifiedQuote: 'El cabezal se cambió en todos los equipos de la planta.',
    missing: 'El registro de desviación no recoge la verificación de las cajas retenidas.',
    capa: 'La CAPA no muestra la evaluación del impacto en otros lotes que pide la SOP.',
    question: '¿Se revisaron los lotes fabricados con el mismo cabezal?',
    description: 'En el control en proceso se ven cajas con el número de lote impreso de forma ilegible. Las cajas no han salido de la línea.',
    document: 'Registro de desviación. Durante el turno de mañana se detectan cajas con el lote ilegible en la línea 2. Se retienen las cajas afectadas y se avisa a calidad.',
    documentQuote: 'se detectan cajas con el lote ilegible en la línea 2',
    documentSection: '2 Descripción',
    sop: 'Toda desviación se registra en el plazo de un día laborable y se evalúa su impacto en otros lotes antes de proponer la CAPA.',
    sopQuote: 'se evalúa su impacto en otros lotes antes de proponer la CAPA',
    sopSection: '5 Evaluación',
  },
  en: {
    supported: 'The event description places the defect before the batch was released.',
    downgraded: 'The impact on other batches is not ruled out.',
    unverifiedQuote: 'The print head was replaced on every line of the site.',
    missing: 'The deviation record does not include the check of the held cartons.',
    capa: 'The CAPA does not show the assessment of impact on other batches that the SOP asks for.',
    question: 'Were the batches printed with the same head reviewed?',
    description: 'During the in-process check some cartons show an illegible batch number. The cartons have not left the line.',
    document: 'Deviation record. During the morning shift cartons with an illegible batch number are found on line 2. The affected cartons are held and quality is informed.',
    documentQuote: 'cartons with an illegible batch number are found on line 2',
    documentSection: '2 Description',
    sop: 'Every deviation is recorded within one working day and its impact on other batches is assessed before a CAPA is proposed.',
    sopQuote: 'its impact on other batches is assessed before a CAPA is proposed',
    sopSection: '5 Assessment',
  },
} as const;

/** A synthetic passage of ICH Q9(R1), with the attribution CRP-D2 gives ICH's sources (an adapted extract). */
export const SEEDED_CORPUS = {
  content: 'The level of effort, formality and documentation of the quality risk management process should be commensurate with the level of risk.',
  quote: 'should be commensurate with the level of risk',
  corpus: {
    sourceCode: 'ICH-Q9',
    sourceTitle: 'Quality Risk Management',
    edition: 'R1 (2023)',
    language: 'en',
    state: 'current',
    licence: 'ich-reuse',
    attribution: '© ICH. Text extracted and adapted by Mezq (modified) from the EU Step 5 edition published by the European Medicines Agency (© EMA)',
  },
} as const;

type Passage = Pick<ContextPassage, 'handle' | 'kind' | 'content'> & { path?: string; role?: ContextPassage['role']; sourceId?: string; sectionPath?: string[]; page?: string; corpus?: ContextPassage['corpus'] };

/**
 * Seeds one evaluation of the case's submitted revision in `state`, requested by `userId` (who must
 * be allowed to write the case, CAS-D8): a completed one (see above) leaves the case `evaluated`; a
 * failed one (`unavailable`) or an unknown one leave it as it was. Returns the evaluation's and
 * run's ids.
 */
export async function seedEvaluation(
  appUrl: string,
  input: {
    organizationId: string;
    caseId: string;
    revisionId: string;
    userId: string;
    state: SeededState;
    /** A failed one's code; `unavailable` by default. */
    errorCode?: EvaluationErrorCode;
    /** A completed one with nothing to decide: no finding (of the rules or the model) and no section value (REV-D6's `open`). */
    empty?: boolean;
    /** The pages of every linked document whose text could not be read (KNW-D3); none by default. */
    pagesWithoutText?: number[];
  },
): Promise<{ evaluationId: string; runId: string }> {
  const pool = new pg.Pool({ connectionString: appUrl, max: 1 });
  try {
    const db = schemaDb<EvaluationsDB>(pool, 'evaluations');
    return await withTenant(db, input.organizationId, input.userId, async (trx) => {
      const start = await beginEvaluation(trx, input.organizationId, input.caseId, input.revisionId, input.userId);
      if (typeof start === 'string') throw new Error(`the case cannot be evaluated: ${start}`);
      const evaluationId = randomUUID();
      const runId = randomUUID();
      const language = start.content.header.language;
      const text = SEEDED[language];
      const title = start.content.header.title ?? 'Synthetic deviation title for the tests';
      const description = start.content.event.description ?? text.description;
      // The cited phrase: the description's first sentence, so the highlight is part of the passage.
      const quote = description.split('. ')[0] as string;
      const link = start.documents.find((l) => l.role === 'deviation_report') ?? start.documents[0];
      const linked = new Set(start.documents.map((l) => l.versionId));
      const sop = (await currentSops(trx, input.organizationId)).find((s) => !linked.has(s.versionId));
      const finishedAt = now();
      const completed = input.state === 'completed';

      const passages: Passage[] = [
        { handle: 'P001', kind: 'case_field', path: 'header.title', content: title },
        { handle: 'P002', kind: 'case_field', path: 'event.description', content: description },
        ...(link ? [{ handle: 'P003', kind: 'case_document' as const, role: link.role, sourceId: link.versionId, sectionPath: [text.documentSection], page: '2', content: text.document }] : []),
        ...(sop ? [{ handle: 'P004', kind: 'sop' as const, role: 'sop' as const, sourceId: sop.versionId, sectionPath: [text.sopSection], content: text.sop }] : []),
        { handle: 'P005', kind: 'corpus', sourceId: randomUUID(), sectionPath: ['4'], content: SEEDED_CORPUS.content, corpus: SEEDED_CORPUS.corpus },
      ];
      const handles = new Set(passages.map((p) => p.handle));
      const contentOf = new Map(passages.map((p) => [p.handle, p.content]));
      const cites = (handle: string, q: string) => (handles.has(handle) ? [{ ref: handle, quote: q }] : []);

      const claim = { id: 'c01', kind: 'observation' as const, severity: 'low' as const, statement: text.supported, citations: cites('P002', quote), ruleRef: null };
      const weak = { id: 'c02', kind: 'risk' as const, severity: 'medium' as const, statement: text.downgraded, citations: [{ ref: 'P002', quote: text.unverifiedQuote }], ruleRef: null };
      const missing = { id: 'c03', kind: 'missing_evidence' as const, severity: 'medium' as const, statement: text.missing, citations: cites('P003', text.documentQuote), ruleRef: null };
      const capa = { id: 'c04', kind: 'gap' as const, severity: 'high' as const, statement: text.capa, citations: [...cites('P004', text.sopQuote), ...cites('P005', SEEDED_CORPUS.quote)], ruleRef: null };
      const output: EvaluationOutputV1 = {
        language,
        sections: {
          classification: { status: 'assessed', proposed: 'minor', claims: [claim] },
          impact: { status: 'assessed', claims: [weak] },
          missingEvidence: { claims: missing.citations.length > 0 ? [missing] : [] },
          contradictions: { claims: [] },
          rootCause: { status: 'insufficient_evidence', strength: null, claims: [] },
          capa: { status: 'assessed', adequacy: 'partially_adequate', claims: [capa] },
          effectiveness: { status: 'insufficient_evidence', claims: [] },
          recommendation: { status: 'insufficient_evidence', proposal: null, claims: [] },
        },
        questions: [text.question],
      };
      // As verification leaves them (EVL-D5): impact had no verified citation, so it is insufficient.
      const allSections: SectionView[] = [
        { section: 'classification', status: 'assessed', value: 'minor' },
        { section: 'impact', status: 'insufficient_evidence', value: null },
        { section: 'missing_evidence', status: null, value: null },
        { section: 'contradictions', status: null, value: null },
        { section: 'root_cause', status: 'insufficient_evidence', value: null },
        { section: 'capa', status: 'assessed', value: 'partially_adequate' },
        { section: 'effectiveness', status: 'insufficient_evidence', value: null },
        { section: 'recommendation', status: 'insufficient_evidence', value: null },
      ];
      const allFindings = [
        { section: 'classification', c: claim, downgraded: false },
        { section: 'impact', c: weak, downgraded: true },
        ...(missing.citations.length > 0 ? [{ section: 'missing_evidence', c: missing, downgraded: false }] : []),
        { section: 'capa', c: capa, downgraded: false },
      ];
      // Nothing to decide: every section without a value, no claim of the model.
      const sections = input.empty ? allSections.map((x) => ({ ...x, value: null })) : allSections;
      const modelFindings = input.empty ? [] : allFindings;
      const citationCount = modelFindings.reduce((n, f) => n + f.c.citations.length, 0);
      const counts: RunCounts = input.empty
        ? { claims: 0, citations: 0, verifiedCitations: 0, downgradedClaims: 0, ruleFindings: 0 }
        : { claims: modelFindings.length, citations: citationCount, verifiedCitations: citationCount - 1, downgradedClaims: 1, ruleFindings: 1 };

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
          error_code: input.state === 'failed' ? (input.errorCode ?? 'unavailable') : input.state === 'outcome_unknown' ? 'outcome_unknown' : null,
          output: completed ? JSON.stringify(input.empty ? emptied(output) : output) : null,
          output_sha256: completed ? sha256Hex(canonicalJson(input.empty ? emptied(output) : output)) : null,
          sections: completed ? JSON.stringify(sections) : null,
          counts: completed ? JSON.stringify(counts) : null,
        })
        .execute();
      // What the rule's finding comes from, as the snapshot keeps it: the failed result, word for word.
      const failedRules: RuleResult[] = completed && !input.empty ? [{ ruleId: 'capa_effectiveness', outcome: 'failed', ...RULE_META.capa_effectiveness, target: null, messageKey: 'cases.rules.capa_effectiveness.failed', params: {} }] : [];
      // Written as freeze writes it, so its hash is the one its rows give and the seed verifies as a real one does.
      const ids = await writeSnapshot(trx, input.organizationId, {
        evaluationId,
        revision: { caseId: start.caseId, revisionId: start.revisionId, contentSha256: start.contentSha256 },
        ruleset: start.ruleRun && { runId: start.ruleRun.id, version: start.ruleRun.rulesetVersion, sha256: start.ruleRun.rulesetSha256 },
        failedRules,
        corpusRelease: { id: randomUUID(), number: 1, manifestSha256: sha256Hex('seed-release'), embeddingProfile: 'embedding-titan-v2-1024' },
        libraryEmbeddingProfile: 'embedding-titan-v2-1024',
        retrieval: { version: RETRIEVAL_VERSION, params: RETRIEVAL_PARAMS },
        sources: {
          documents: start.documents.map((l) => ({ role: l.role, evidenceKind: l.evidenceKind, documentId: l.documentId, versionId: l.versionId, sha256: l.sha256, pagesWithoutText: input.pagesWithoutText ?? [] })),
          sops: sop ? [{ documentId: sop.documentId, versionId: sop.versionId, number: sop.number, sha256: sop.sha256 }] : [],
        },
        queries: [],
        embeddingCallIds: [],
        pseudonymization: { enabled: false, termCount: 0, termsSha256: sha256Hex('[]'), schemeVersion: PSEUDONYM_SCHEME_VERSION },
        language,
        factsText: '{}',
        rulesText: '',
        contextTruncated: false,
        partialDocuments: [],
        omittedDocuments: [],
        inputSha256: sha256Hex('seed'),
        tokens: {},
        requestBytes: 1,
        frozenAt: finishedAt,
        passages: passages.map((p) => ({
          handle: p.handle,
          kind: p.kind,
          path: p.path ?? null,
          role: p.role ?? null,
          sourceId: p.sourceId ?? null,
          chunkId: null,
          ordinal: 0,
          content: p.content,
          sent: p.content,
          sectionPath: p.sectionPath ?? [],
          pageStart: null,
          pageEnd: null,
          pageLabelStart: p.page ?? null,
          pageLabelEnd: p.page ?? null,
          paragraphStart: null,
          paragraphEnd: null,
          charStart: null,
          charEnd: null,
          corpus: p.corpus ?? null,
          provenance: [],
          tokens: Math.ceil(p.content.length / 4),
        })),
      });
      if (completed && !input.empty) {
        const base = { organization_id: input.organizationId, run_id: runId };
        const rows = [
          // A rule's finding comes first, with its catalog key and no statement (EVL-D5).
          { ...base, id: randomUUID(), ordinal: 1, origin: 'rule', section: 'effectiveness', kind: 'gap', severity: 'medium', statement: null, message_key: 'cases.rules.capa_effectiveness.failed', params: JSON.stringify({}), rule_id: 'capa_effectiveness', rule_target: null, support: 'supported', downgraded: false, ai_generated: false, claim_id: null },
          ...modelFindings.map((f, i) => ({
            ...base,
            id: randomUUID(),
            ordinal: i + 2,
            origin: 'model',
            section: f.section,
            kind: f.c.kind,
            severity: f.c.severity,
            statement: f.c.statement,
            support: f.downgraded ? 'insufficient_evidence' : 'supported',
            downgraded: f.downgraded,
            ai_generated: true,
            claim_id: f.c.id,
          })),
        ];
        await trx.insertInto('findings').values(rows).execute();
        const citations = modelFindings.flatMap((f, i) =>
          f.c.citations.map((c, j) => {
            const content = contentOf.get(c.ref) as string;
            const at = f.downgraded ? -1 : content.indexOf(c.quote);
            return {
              id: randomUUID(),
              organization_id: input.organizationId,
              finding_id: (rows[i + 1] as { id: string }).id,
              ordinal: j + 1,
              passage_handle: c.ref,
              passage_id: ids.get(c.ref) ?? null,
              quote: c.quote,
              verified: at >= 0,
              match_start: at >= 0 ? at : null,
              match_end: at >= 0 ? at + c.quote.length : null,
            };
          }),
        );
        await trx.insertInto('citations').values(citations).execute();
      }
      await endEvaluation(trx, input.organizationId, input.caseId, input.revisionId, completed ? { kind: 'completed', evaluationId } : { kind: 'not_completed' });
      return { evaluationId, runId };
    });
  } finally {
    await pool.end();
  }
}

/** The output of an evaluation with nothing to decide: no claim and no proposed value in any section. */
function emptied(output: EvaluationOutputV1): EvaluationOutputV1 {
  return {
    ...output,
    sections: {
      classification: { status: 'insufficient_evidence', proposed: null, claims: [] },
      impact: { status: 'insufficient_evidence', claims: [] },
      missingEvidence: { claims: [] },
      contradictions: { claims: [] },
      rootCause: { status: 'insufficient_evidence', strength: null, claims: [] },
      capa: { status: 'insufficient_evidence', adequacy: null, claims: [] },
      effectiveness: { status: 'insufficient_evidence', claims: [] },
      recommendation: { status: 'insufficient_evidence', proposal: null, claims: [] },
    },
  };
}

/** Runs `statements` as the owner in one transaction. */
async function asOwner(statements: [string, unknown[]][]): Promise<void> {
  const client = new pg.Client({ connectionString: urls.admin });
  await client.connect();
  try {
    await client.query('begin');
    for (const [text, values] of statements) await client.query(text, values);
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    await client.end();
  }
}

/**
 * A failed rerun of a seeded evaluation asked for by `requestedBy`, written as the owner: the rerun
 * command needs the model, and the tests above this core only need who asked for it (REV-D5).
 */
export const addFailedRerun = (evaluationId: string, requestedBy: string) =>
  asOwner([
    [
      `insert into evaluations.runs (id, organization_id, evaluation_id, number, state, idempotency_key, reason, requested_by, job_id, ai_request_id,
         profile_id, profile_hash, prompt_version, prompt_sha256, output_schema_version, output_schema_sha256, finished_at, error_code)
       select gen_random_uuid(), r.organization_id, r.evaluation_id, (select max(number) + 1 from evaluations.runs where evaluation_id = $1), 'failed',
         'seed-rerun-' || gen_random_uuid(), 'Seeded rerun for the tests', $2, gen_random_uuid(), gen_random_uuid(),
         r.profile_id, r.profile_hash, r.prompt_version, r.prompt_sha256, r.output_schema_version, r.output_schema_sha256, now(), 'unavailable'
       from evaluations.runs r where r.evaluation_id = $1 and r.number = 1`,
      [evaluationId, requestedBy],
    ],
  ]);

/** Changes a stored passage's clear content behind its trigger, keeping its hash, as a tampering would. */
export const tamperPassageContent = (passageId: string, content: string) =>
  asOwner([
    ['alter table evaluations.passages disable trigger passages_immutable', []],
    ['update evaluations.passages set content = $2 where id = $1', [passageId, content]],
    ['alter table evaluations.passages enable trigger passages_immutable', []],
  ]);

/**
 * Leaves a run as a server of an earlier release queued it: other versions than this one's, written
 * behind the trigger that keeps them.
 */
export const queuedByAnotherRelease = (runId: string) =>
  asOwner([
    ['alter table evaluations.runs disable trigger runs_versions', []],
    [
      `update evaluations.runs set profile_id = 'completion-earlier', profile_hash = repeat('1', 64), prompt_version = 'evaluation-0.9.0', prompt_sha256 = repeat('2', 64),
         output_schema_version = 'mezq.evaluation.v0', output_schema_sha256 = repeat('3', 64) where id = $1`,
      [runId],
    ],
    ['alter table evaluations.runs enable trigger runs_versions', []],
  ]);

/** Changes a stored finding, citation or run by its id, or a snapshot by its evaluation's, behind its trigger, as a tampering or a bad restore would. */
export const tamperEvaluation = (table: 'findings' | 'citations' | 'runs' | 'snapshots', id: string, set: string) =>
  asOwner([
    [`alter table evaluations.${table} disable trigger user`, []],
    [`update evaluations.${table} set ${set} where ${table === 'snapshots' ? 'evaluation_id' : 'id'} = $1`, [id]],
    [`alter table evaluations.${table} enable trigger user`, []],
  ]);

/** Leaves an evaluation's snapshot as one frozen under an earlier pseudonymization scheme, with the same terms. */
export const frozenUnderAnotherScheme = (evaluationId: string) =>
  asOwner([
    ['alter table evaluations.snapshots disable trigger snapshots_immutable', []],
    [`update evaluations.snapshots set pseudonymization = jsonb_set(pseudonymization, '{schemeVersion}', '"pseudonym-1"') where evaluation_id = $1`, [evaluationId]],
    ['alter table evaluations.snapshots enable trigger snapshots_immutable', []],
  ]);
