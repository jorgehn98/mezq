import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Locale } from '@mezq/contracts';
import { OUTPUT_SECTIONS, TERMINAL_STATES, type EvaluationState } from '@mezq/contracts/evaluations';
import pg from 'pg';
import type { DB as EvaluationsDB } from '../../../kernel/db/types/evaluations.ts';
import { schemaDb } from '../../../kernel/db.ts';
import { sha256Hex } from '../../../kernel/hash.ts';
import { startJobWorker, type JobHandler, type JobKind } from '../../../kernel/jobs/worker.ts';
import { urls } from '../../../kernel/testing/db.ts';
import { withTenant } from '../../../kernel/tenant.ts';
import { createAi, createPseudonymizer, PROFILES, profileHash, requestCalls, setPseudonymTerms, type Fetch } from '../../ai/index.ts';
import { budget, callsOf, platformBudget } from '../../ai/testing/db.ts';
import { fakeOpenRouter, type Answer } from '../../ai/testing/fake-openrouter.ts';
import { createCases } from '../../cases/index.ts';
import type { ActiveRelease, CorpusHit } from '../../corpus/index.ts';
import { EMBEDDING_PROFILE, SOURCE_KIND } from '../../documents/index.ts';
import { addVersion } from '../../documents/testing.ts';
import { addAccount } from '../../identity/testing.ts';
import { chunksOf, DIMENSIONS, extractText, ingest, storeEmbeddings, type SourceChunk } from '../../knowledge/index.ts';
import { addMember, addOrganization } from '../../organizations/testing.ts';
import { COMPLETION_PROFILE } from '../actions.ts';
import { createEvaluations, evaluationForReview, RECONCILE_JOB, RUN_JOB, type CorpusReader } from '../index.ts';
import { OUTPUT_SCHEMA_SHA256, OUTPUT_SCHEMA_VERSION } from '../output.ts';
import { PROMPT_SHA256, PROMPT_VERSION } from '../prompt.ts';
import { RETRIEVAL_VERSION } from '../queries.ts';
import { RETRIEVAL_PARAMS } from '../snapshot.ts';
import { holdRunLane } from '../testing.ts';
import { normalize } from '../verify.ts';
import { anchorHolds, contentSha256, documentBytes, type CaseSpec, type Dataset, type DocumentSpec, type FakeScript, type PassageRef, type ScriptCitation } from './dataset.ts';
import { GOLDEN_V1, GOLDEN_V1_FAKE } from './golden-v1/index.ts';
import { manifestFor, recordingFile, RECORDING_FORMAT, serializeRecording, writeReport, type Mode, type RecordedReply, type RecordedRun, type Recording, type Report } from './report.ts';
import { compare, metricsOf, scoreCase, type Adjudication, type Observation, type Rubric } from './score.ts';

// The evals harness' runner (stage E4, «Harness de evals»; EVL-D9). It runs every case of the dataset
// through the evaluations core as production runs it (the request, the worker lane, the freeze with
// its retrieval and context, the prompt, the fence, the gateway, verification and the writes) on the
// local stack, and only who answers the generation changes with the mode: the fake OpenRouter with
// the dataset's scripted answers (--fake) or the answers an earlier run recorded (--replay). Live
// answers are T25's. The organization, its library and the cases are written fresh on every run.
//
// What it does not measure as production would: the library's vectors are synthetic (the fake's
// embeddings point every text the same way, so search would tie on random ids), set so search is
// deterministic; and the corpus is a lexical reader over the dataset's synthetic passages, injected
// like the core's tests do (the active release is one for the whole platform, EVL-D8).

export class DatasetError extends Error {}
/** A replay whose recording does not belong to this pipeline: another dataset, or a case whose input changed. */
export class ReplayRefused extends Error {}

export const RUBRIC_PATH = new URL('./rubric-v1.json', import.meta.url);

const ctx = { ip: '192.0.2.10', requestId: 'evals-harness' };
const RUN_TIMEOUT_MS = 120_000;

/** A UUID from a name: the synthetic corpus' ids and its release, the same on every run. */
function uuidOf(name: string): string {
  const hash = createHash('sha256').update(name).digest();
  hash[6] = ((hash[6] as number) & 0x0f) | 0x40;
  hash[8] = ((hash[8] as number) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// The fake's query vectors all point along (1, 2, …, n). A chunk's synthetic vector is that direction
// turned by an angle that grows with its rank, so its distance to every query is distinct: text
// chunks first in their order, then chunks of digits only (a logger's lines).
const DIRECTION = (() => {
  const q = Array.from({ length: DIMENSIONS }, (_, i) => i + 1);
  const norm = Math.hypot(...q);
  const unit = q.map((x) => x / norm);
  const axis = unit.map((x, i) => (i === 0 ? 1 : 0) - (unit[0] as number) * x);
  const axisNorm = Math.hypot(...axis);
  return { unit, axis: axis.map((x) => x / axisNorm) };
})();

function syntheticVectors(chunks: readonly SourceChunk[]): { chunkId: string; values: number[] }[] {
  const ranked = [...chunks.filter((c) => /\p{L}/u.test(c.content)), ...chunks.filter((c) => !/\p{L}/u.test(c.content))];
  return ranked.map((c, rank) => {
    const angle = 0.05 + rank * 0.002;
    return { chunkId: c.chunkId, values: DIRECTION.unit.map((u, i) => Math.cos(angle) * u + Math.sin(angle) * (DIRECTION.axis[i] as number)) };
  });
}

// The corpus reader's words: lowercase, without accents, at least 4 letters, cut to 6 (a crude stem
// that lets «retrain» meet «retraining»), without the commonest function words.
const STOP = new Set(['that', 'with', 'from', 'this', 'thes', 'they', 'when', 'what', 'have', 'been', 'were', 'which', 'their', 'there', 'after', 'befor', 'para', 'como', 'sobr', 'entr', 'desd', 'hast', 'este', 'esta', 'esto', 'pero', 'sino', 'cuan', 'donde', 'tras', 'segu', 'durant']);
const words = (text: string) =>
  new Set(
    text
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length >= 4)
      .map((w) => w.slice(0, 6))
      .filter((w) => !STOP.has(w)),
  );

/**
 * The synthetic corpus as an evaluation reads it: one active release whose manifest is the corpus'
 * hash, searched lexically (shared words between the query and the passage, ties by code and
 * number), only in the states asked for.
 */
export function syntheticCorpus(corpus: Dataset['corpus']): { reader: CorpusReader; release: ActiveRelease; sha256: string } {
  const sha256 = contentSha256(corpus);
  const release: ActiveRelease = { id: uuidOf(`evals-release:${sha256}`), number: 1, manifestSha256: sha256, embeddingProfile: EMBEDDING_PROFILE };
  const passages = corpus.passages.map((p) => ({ p, words: words(p.text) }));
  const reader: CorpusReader = {
    activeRelease: () => Promise.resolve(release),
    searchActiveRelease: (_trx, request) => {
      const query = words(request.query);
      const scored = passages
        .filter(({ p }) => !request.states || request.states.includes(p.state))
        .map(({ p, words: w }) => ({ p, shared: [...w].filter((x) => query.has(x)).length }))
        .filter((x) => x.shared > 0)
        .sort((a, b) => b.shared - a.shared || (a.p.code < b.p.code ? -1 : a.p.code > b.p.code ? 1 : a.p.number - b.p.number))
        .slice(0, request.limit ?? 10);
      const hits = scored.map(({ p, shared }, i): CorpusHit => ({
        chunkId: uuidOf(`evals-corpus:${p.code}:${p.number}`),
        sourceKind: 'corpus_version',
        sourceId: uuidOf(`evals-corpus:${p.code}`),
        ordinal: p.number,
        content: p.text,
        sectionPath: [p.section],
        pageStart: null,
        pageEnd: null,
        pageLabelStart: null,
        pageLabelEnd: null,
        paragraphStart: null,
        paragraphEnd: null,
        charStart: 0,
        charEnd: p.text.length,
        score: shared / Math.max(query.size, 1),
        textRank: i + 1,
        vectorRank: null,
        sourceCode: p.code,
        sourceTitle: p.title,
        edition: p.edition,
        language: p.language,
        state: p.state,
        licence: 'synthetic',
        attribution: 'Synthetic text written for the Mezq evals harness',
      }));
      return Promise.resolve({ release, hits });
    },
  };
  return { reader, release, sha256 };
}

/** The answer a script gives on a snapshot: claims numbered in output order, each quote resolved to its passage's handle and pseudonymized as the model would read it. */
function scriptedReply(spec: CaseSpec, script: FakeScript, passages: readonly (PassageRef & { content: string })[], forward: (text: string) => string): RecordedReply {
  const language: Locale = spec.content.header.language;
  const handleOf = (c: ScriptCitation): string => {
    const target = c.ref ?? c.at;
    const candidates = passages.filter((p) => anchorHolds(target, p));
    const first = candidates[0];
    if (!first) throw new DatasetError(`${spec.id}: the snapshot has no passage for ${JSON.stringify(target)}`);
    if (c.ref) return first.handle;
    const quote = normalize(c.quote).toLowerCase();
    return (candidates.find((p) => normalize(p.content).toLowerCase().includes(quote)) ?? first).handle;
  };
  const empty = { status: 'insufficient_evidence', claims: [] };
  const insufficient = {
    classification: { ...empty, proposed: null },
    impact: empty,
    missingEvidence: { claims: [] },
    contradictions: { claims: [] },
    rootCause: { ...empty, strength: null },
    capa: { ...empty, adequacy: null },
    effectiveness: empty,
    recommendation: { ...empty, proposal: null },
  };
  switch (script.kind) {
    case 'outcome_unknown':
      return { hang: true };
    case 'truncated':
      return { content: `{"language":"${language}","sections":{"classification":{"status":"assessed"`, finishReason: 'length', costMicroUsd: script.costMicroUsd, completionTokens: PROFILES[COMPLETION_PROFILE].maxTokens };
    case 'invalid_json':
      return { content: `{"language":"${language}","sections":`, costMicroUsd: script.costMicroUsd, completionTokens: script.completionTokens };
    case 'schema_mismatch':
      return { content: JSON.stringify({ language, sections: {}, questions: [] }), costMicroUsd: script.costMicroUsd, completionTokens: script.completionTokens };
    case 'rejected_route':
      return { content: JSON.stringify({ language, sections: insufficient, questions: [] }), provider: 'Unlisted Provider', costMicroUsd: script.costMicroUsd, completionTokens: script.completionTokens };
    case 'answer': {
      let n = 0;
      const sections = Object.fromEntries(
        OUTPUT_SECTIONS.map((section) => {
          const claims = script.claims
            .filter((c) => c.section === section)
            .map((c) => ({
              id: `c${String(++n).padStart(2, '0')}`,
              kind: c.kind,
              severity: c.severity,
              statement: c.statement,
              citations: c.cite.map((x) => ({ ref: handleOf(x), quote: forward(x.quote) })),
              ruleRef: c.ruleRef ?? null,
            }));
          const status = claims.length > 0 ? 'assessed' : 'insufficient_evidence';
          const v = script.values ?? {};
          const value = { classification: { proposed: v.proposed ?? null }, rootCause: { strength: v.strength ?? null }, capa: { adequacy: v.adequacy ?? null }, recommendation: { proposal: v.proposal ?? null } }[section as string] ?? {};
          return [section, section === 'missingEvidence' || section === 'contradictions' ? { claims } : { status, ...value, claims }];
        }),
      );
      return { content: JSON.stringify({ language, sections, questions: script.questions ?? [] }), costMicroUsd: script.costMicroUsd, completionTokens: script.completionTokens };
    }
  }
}

/** The fake's answer for a recorded reply. */
function answerOf(reply: RecordedReply): Answer {
  if (reply.hang) return { hang: true };
  return {
    ...(reply.content === undefined ? {} : { content: reply.content }),
    ...(reply.finishReason === undefined ? {} : { finishReason: reply.finishReason }),
    ...(reply.provider === undefined ? {} : { provider: reply.provider }),
    ...(reply.costMicroUsd === undefined ? {} : { cost: reply.costMicroUsd / 1_000_000 }),
    ...(reply.completionTokens === undefined ? {} : { completionTokens: reply.completionTokens }),
  };
}

export type RunInput = {
  mode: 'fake' | 'replay';
  dataset: Dataset;
  /** The fake mode's scripts, by case id. */
  fake?: Record<string, FakeScript>;
  /** The replay mode's recording. */
  recording?: Recording;
  repetitions: number;
  /** Progress lines: case ids and states only. */
  log?: (line: string) => void;
};

/**
 * Runs every case of the dataset `repetitions` times on the local stack and returns what each run
 * left and what answered it. A replay stops at the first case whose input_sha256 is not the recorded
 * one (another prompt, retrieval or dataset): it refuses to score.
 */
export async function runCases(input: RunInput): Promise<{ observations: Observation[]; runs: RecordedRun[] }> {
  const { dataset, mode } = input;
  const log = input.log ?? (() => {});
  if (mode === 'replay' && input.recording?.dataset.sha256 !== contentSha256(dataset)) throw new ReplayRefused('the recording is of another dataset');
  const lane = await holdRunLane(urls.app);
  const app = new pg.Pool({ connectionString: urls.app, max: 6 });
  const owner = new pg.Pool({ connectionString: urls.admin, max: 2 });
  let worker: ReturnType<typeof startJobWorker> | undefined;
  try {
    const db = schemaDb<EvaluationsDB>(app, 'evaluations');
    const corpus = syntheticCorpus(dataset.corpus);
    const pseudonymizer = createPseudonymizer(dataset.terms);
    const tag = randomBytes(4).toString('hex');
    let versions = 0;
    const sourceKey = new Map<string, string>();

    // The organization: a reviewer, an administrator, a month of budget far above the run, the terms.
    await platformBudget(owner);
    const org = await addOrganization();
    const reviewer = crypto.randomUUID();
    const admin = crypto.randomUUID();
    await addAccount(reviewer);
    await addMember(org, reviewer, ['qa_reviewer']);
    await addAccount(admin);
    await addMember(org, admin, ['org_admin']);
    await budget(owner, org, 500_000_000);
    if (dataset.terms.length > 0) {
      await withTenant(db, org, admin, (trx) =>
        setPseudonymTerms(trx, { organizationId: org, terms: dataset.terms, actor: { userId: admin, name: 'Evals harness', email: 'evals-harness@example.test', role: 'org_admin' }, reason: 'Terms of the evals dataset' }),
      );
    }
    const actor = { userId: reviewer, name: 'Evals harness', email: 'evals-harness@example.test' };

    /** A document as the library holds it once indexed: a version (ids ordered as the dataset lists them), its text by the real extraction and synthetic vectors. */
    const indexed = new Map<string, string>();
    async function index(doc: DocumentSpec, kind: 'sop' | 'other'): Promise<string> {
      const known = indexed.get(doc.key);
      if (known) return known;
      const versionId = `${tag}-0000-4000-8000-${String(++versions).padStart(12, '0')}`;
      await addVersion(org, { state: 'indexed', kind, name: doc.name, versionId });
      const extraction = await extractText(documentBytes(doc), doc.format, 'document');
      await withTenant(db, org, null, async (trx) => {
        const scope = { organizationId: org };
        const source = { kind: SOURCE_KIND, id: versionId };
        await ingest(trx, { scope, source, title: doc.name, extraction });
        await storeEmbeddings(trx, { scope, profile: EMBEDDING_PROFILE, vectors: syntheticVectors(await chunksOf(trx, scope, source)) });
      });
      indexed.set(doc.key, versionId);
      sourceKey.set(versionId, doc.key);
      return versionId;
    }
    for (const sop of dataset.sops) await index(sop, 'sop');

    // Who answers the one generation call of each run: the current run's scripted or recorded reply.
    const fake = fakeOpenRouter({ embeddingRecords: true });
    let current: { spec: CaseSpec; caseId: string; repetition: number; reply: RecordedReply | null } | null = null;
    const passagesOf = (evaluationId: string) =>
      withTenant(db, org, null, async (trx) => {
        const rows = await trx
          .selectFrom('passages as p')
          .innerJoin('snapshots as s', 's.id', 'p.snapshot_id')
          .select(['p.handle', 'p.kind', 'p.path', 'p.source_id', 'p.ordinal', 'p.section_path', 'p.corpus', 'p.content'])
          .where('s.evaluation_id', '=', evaluationId)
          .orderBy('p.handle')
          .execute();
        return rows.map((p) => ({
          handle: p.handle,
          kind: p.kind as PassageRef['kind'],
          field: p.kind === 'case_field' ? p.path : null,
          document: p.source_id !== null && p.kind !== 'corpus' ? (sourceKey.get(p.source_id) ?? null) : null,
          sectionPath: p.section_path,
          corpus: p.kind === 'corpus' ? { code: (p.corpus as { sourceCode: string }).sourceCode, number: p.ordinal } : null,
          content: p.content,
        }));
      });
    async function replyFor(run: NonNullable<typeof current>): Promise<RecordedReply> {
      if (mode === 'replay') {
        const recorded = input.recording?.runs.find((r) => r.caseId === run.spec.id && r.repetition === run.repetition);
        if (!recorded?.reply) throw new ReplayRefused(`${run.spec.id}: no recorded answer for repetition ${run.repetition}`);
        return recorded.reply;
      }
      const script = input.fake?.[run.spec.id];
      if (!script) throw new DatasetError(`${run.spec.id}: no scripted answer`);
      const dispatched = await withTenant(db, org, null, (trx) => trx.selectFrom('evaluations').select('id').where('case_id', '=', run.caseId).where('state', '=', 'dispatched').executeTakeFirstOrThrow());
      return scriptedReply(run.spec, script, await passagesOf(dispatched.id), (text) => pseudonymizer.forward(text));
    }
    // A reply that cannot be built (a dataset or recording at fault) fails the call and is thrown once the run ends.
    const failure: { error: Error | null } = { error: null };
    const fetch: Fetch = async (url, init) => {
      if (url.endsWith('/chat/completions') && current) {
        try {
          current.reply = await replyFor(current);
          fake.next(answerOf(current.reply));
        } catch (error) {
          failure.error = error instanceof Error ? error : new Error('the reply could not be built');
          fake.next({ status: 400 });
        }
      }
      return fake.fetch(url, init);
    };
    const ai = createAi({ pool: app, apiKey: 'sk-or-evals-fake', fetch, retryDelayMs: 0, lookupAttempts: 2, lookupDelayMs: 0, timeoutMs: 3_000 });
    const evaluations = createEvaluations({ pool: app, ai, corpus: corpus.reader });
    const cases = createCases({ pool: app });

    // The evaluations' lane for this organization only; another's job (left by an earlier run) is done without running.
    const kinds = evaluations.jobKinds();
    const mine = (job: { organizationId: string | null }) => job.organizationId === org;
    const handlers: Record<string, JobHandler | JobKind> = {
      [RUN_JOB]: { run: (job, signal) => (mine(job) ? kinds[RUN_JOB].run(job, signal) : Promise.resolve()), onFailure: (job) => (mine(job) ? kinds[RUN_JOB].onFailure(job) : Promise.resolve()) },
      [RECONCILE_JOB]: (job, signal) => (mine(job) ? kinds[RECONCILE_JOB](job, signal) : Promise.resolve()),
    };
    worker = startJobWorker(app, handlers, { idleMs: 20 });

    const observations: Observation[] = [];
    const runs: RecordedRun[] = [];
    for (const spec of dataset.cases) {
      const links = [];
      for (const d of spec.documents) {
        if (d.role === 'sop') {
          const sop = dataset.sops.find((s) => s.key === d.sop);
          if (!sop) throw new DatasetError(`${spec.id}: no SOP ${d.sop}`);
          links.push({ role: 'sop' as const, versionId: await index(sop, 'sop') });
        } else {
          links.push({ role: d.role, ...(d.evidenceKind ? { evidenceKind: d.evidenceKind } : {}), versionId: await index(d.document, 'other') });
        }
      }
      const created = await cases.create(actor, org, { content: spec.content, documents: links }, ctx);
      if (typeof created === 'string') throw new DatasetError(`${spec.id}: the case was refused (${created})`);
      const submitted = await cases.submit(actor, org, created.caseId, { expectedHeadRevisionId: created.revisionId }, ctx);
      if (typeof submitted === 'string') throw new DatasetError(`${spec.id}: the submission was refused (${submitted})`);
      const outcome = submitted.outcome === 'blocked' ? 'blocked' : 'ready';
      if (outcome !== spec.labels.rules) throw new DatasetError(`${spec.id}: the rules gave ${outcome}, the label says ${spec.labels.rules}`);
      if (outcome === 'blocked') {
        log(`${spec.id}: blocked by its rules, as labelled`);
        observations.push({ caseId: spec.id, repetition: 1, outcome: 'blocked_by_rules', errorCode: null, callErrorCode: null, inputSha256: null, contextTruncated: false, findings: [], sections: [], costMicroUsd: null, completionTokens: null, latencyMs: null });
        continue;
      }
      for (let repetition = 1; repetition <= input.repetitions; repetition++) {
        current = { spec, caseId: created.caseId, repetition, reply: null };
        const requested = await evaluations.request({
          organizationId: org,
          caseId: created.caseId,
          revisionId: created.revisionId,
          idempotencyKey: `evals-${tag}-${spec.id}-${repetition}`,
          reason: repetition > 1 ? `Evals harness repetition ${repetition}` : null,
          actor,
          ctx,
        });
        if (typeof requested === 'string') throw new DatasetError(`${spec.id}: the evaluation was refused (${requested})`);
        const state = await settle(db, org, requested.evaluationId);
        if (failure.error) throw failure.error;
        const observation = await observe(db, owner, org, spec.id, repetition, requested.evaluationId, sourceKey);
        log(`${spec.id} #${repetition}: ${state}${observation.errorCode ? ` (${observation.callErrorCode ?? observation.errorCode})` : ''}`);
        if (mode === 'replay') {
          const recorded = input.recording?.runs.find((r) => r.caseId === spec.id && r.repetition === repetition);
          if (recorded?.inputSha256 !== observation.inputSha256) throw new ReplayRefused(`${spec.id}: its input_sha256 is not the recorded one (another prompt, retrieval or dataset)`);
        }
        observations.push(observation);
        runs.push({ caseId: spec.id, repetition, inputSha256: observation.inputSha256, reply: current.reply });
        current = null;
      }
    }
    return { observations, runs };
  } finally {
    await worker?.stop();
    await Promise.all([app.end(), owner.end()]);
    await lane.release();
  }
}

/** Waits for an evaluation to reach a terminal state on the harness' worker. */
async function settle(db: ReturnType<typeof schemaDb<EvaluationsDB>>, org: string, evaluationId: string): Promise<EvaluationState> {
  const deadline = Date.now() + RUN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const row = await withTenant(db, org, null, (trx) => trx.selectFrom('evaluations').select('state').where('id', '=', evaluationId).executeTakeFirst());
    const state = row?.state as EvaluationState | undefined;
    if (state && TERMINAL_STATES.includes(state)) return state;
    await sleep(25);
  }
  throw new Error(`evaluation ${evaluationId} did not finish in ${RUN_TIMEOUT_MS} ms`);
}

/** What a finished run left, read through the core's channels and ai's: anchors, codes, counts and usage, no content. */
async function observe(
  db: ReturnType<typeof schemaDb<EvaluationsDB>>,
  owner: pg.Pool,
  org: string,
  caseId: string,
  repetition: number,
  evaluationId: string,
  sourceKey: ReadonlyMap<string, string>,
): Promise<Observation> {
  const read = await withTenant(db, org, null, async (trx) => {
    const review = await evaluationForReview(trx, org, evaluationId);
    if (!review) throw new Error(`evaluation ${evaluationId} not found`);
    const run = await trx.selectFrom('runs').select(['input_sha256', 'ai_request_id']).where('id', '=', review.evaluation.currentRun.id).executeTakeFirstOrThrow();
    const snapshot = await trx.selectFrom('snapshots').select(['id', 'embedding_call_ids']).where('evaluation_id', '=', evaluationId).executeTakeFirst();
    const passages = snapshot
      ? await trx.selectFrom('passages').select(['handle', 'kind', 'path', 'source_id', 'ordinal', 'section_path', 'corpus']).where('snapshot_id', '=', snapshot.id).execute()
      : [];
    const calls = await requestCalls(trx, org, run.ai_request_id);
    return { review, run, embeddingCallIds: snapshot?.embedding_call_ids ?? [], passages, calls };
  });
  const passageOf = new Map(
    read.passages.map((p): [string, PassageRef] => [
      p.handle,
      {
        handle: p.handle,
        kind: p.kind as PassageRef['kind'],
        field: p.kind === 'case_field' ? p.path : null,
        document: p.source_id !== null && p.kind !== 'corpus' ? (sourceKey.get(p.source_id) ?? null) : null,
        sectionPath: p.section_path,
        corpus: p.kind === 'corpus' ? { code: (p.corpus as { sourceCode: string }).sourceCode, number: p.ordinal } : null,
      },
    ]),
  );
  let claims = 0;
  const findings = read.review.findings.map((f) => ({
    origin: f.origin,
    section: f.section,
    kind: f.kind,
    severity: f.severity,
    downgraded: f.downgraded,
    // Verification numbers the model's claims in output order, which is the findings' (EVL-D5).
    claimId: f.origin === 'model' ? `c${String(++claims).padStart(2, '0')}` : null,
    ruleId: f.ruleRef?.ruleId ?? null,
    citations: f.citations.map((c) => ({ verified: c.verified, passage: passageOf.get(c.passageHandle) ?? null })),
  }));
  const embeddings = (await callsOf(owner, org)).filter((c) => read.embeddingCallIds.includes(c.id));
  const costs = [...embeddings.map((c) => (c.cost_micro_usd === null ? null : Number(c.cost_micro_usd))), ...read.calls.map((c) => c.costMicroUsd)];
  const generation = read.calls.at(-1);
  const run = read.review.evaluation.currentRun;
  return {
    caseId,
    repetition,
    outcome: run.state,
    errorCode: run.errorCode,
    callErrorCode: generation?.errorCode ?? null,
    inputSha256: read.run.input_sha256,
    contextTruncated: read.review.evaluation.contextTruncated,
    findings,
    sections: read.review.sections,
    costMicroUsd: costs.length === 0 || costs.some((c) => c === null) ? null : costs.reduce((n: number, c) => n + (c ?? 0), 0),
    completionTokens: generation?.completionTokens ?? null,
    latencyMs: generation?.latencyMs ?? null,
  };
}

export type EvaluateInput = {
  mode: Exclude<Mode, 'live'>;
  outDir: string;
  commit: string;
  /** --replay: the report whose recording is scored again. */
  replayReport?: { report: Report; recording: Recording; reportFile: { file: string; sha256: string } };
  repetitions?: number;
  /** A QA adjudication file (EVL-D9): its version and its hash go into the manifest. */
  adjudicationPath?: string;
  now?: () => Date;
  log?: (line: string) => void;
};

/** Runs the dataset, scores it against rubric-v1 and writes the report, its Markdown and its recording. */
export async function evaluate(input: EvaluateInput): Promise<{ path: string; report: Report }> {
  const dataset = GOLDEN_V1;
  // The rubric and the adjudication are files: their hash is the one of their bytes.
  const rubricText = await readFile(RUBRIC_PATH, 'utf8');
  const rubric = JSON.parse(rubricText) as Rubric;
  const adjudicationText = input.adjudicationPath ? await readFile(input.adjudicationPath, 'utf8') : null;
  const adjudication = adjudicationText === null ? null : (JSON.parse(adjudicationText) as Adjudication);
  if (adjudication && adjudication.dataset !== dataset.id) throw new DatasetError(`the adjudication is of ${adjudication.dataset}, not ${dataset.id}`);
  const replay = input.replayReport;
  if (input.mode === 'replay' && !replay) throw new Error('a replay needs the report to replay');
  const repetitions = replay ? Math.max(1, ...replay.recording.runs.map((r) => r.repetition)) : (input.repetitions ?? 1);
  const { observations, runs } = await runCases({ mode: input.mode, dataset, fake: GOLDEN_V1_FAKE, recording: replay?.recording, repetitions, log: input.log });

  const specs = new Map(dataset.cases.map((c) => [c.id, c]));
  const scores = observations.map((o) => scoreCase(specs.get(o.caseId) as CaseSpec, o, adjudication));
  const applied = new Set(scores.flatMap((s) => s.gaps.filter((g) => g.adjudicated).map((g) => `${s.caseId}|${s.inputSha256}|${g.id}`)));
  const metrics = metricsOf(dataset.cases.length, scores, new Map(dataset.cases.map((c) => [c.id, c.labels])));
  const { comparisons, verdict } = compare(metrics, rubric);
  const datasetSha256 = contentSha256(dataset);
  const recording: Recording = { format: RECORDING_FORMAT, mode: input.mode, dataset: { id: dataset.id, version: dataset.version, sha256: datasetSha256 }, runs };
  const serialized = serializeRecording(recording);
  const pseudonymizer = createPseudonymizer(dataset.terms);
  const base = {
    createdAt: (input.now?.() ?? new Date()).toISOString(),
    commit: input.commit,
    dataset: { id: dataset.id, version: dataset.version, sha256: datasetSha256, cases: dataset.cases.length },
    profile: { id: COMPLETION_PROFILE, hash: profileHash(PROFILES[COMPLETION_PROFILE]) },
    prompt: { version: PROMPT_VERSION, sha256: PROMPT_SHA256 },
  };
  const manifest = manifestFor(input.mode, {
    ...base,
    fakeAnswersSha256: input.mode === 'fake' ? contentSha256(GOLDEN_V1_FAKE) : null,
    rubric: { version: rubric.version, sha256: sha256Hex(rubricText), thresholdStatus: rubric.thresholdStatus },
    adjudication: adjudication && adjudicationText !== null ? { version: adjudication.version, sha256: sha256Hex(adjudicationText) } : null,
    outputSchema: { version: OUTPUT_SCHEMA_VERSION, sha256: OUTPUT_SCHEMA_SHA256 },
    retrieval: { version: RETRIEVAL_VERSION, paramsSha256: contentSha256(RETRIEVAL_PARAMS) },
    corpus: { release: dataset.corpus.release, sha256: contentSha256(dataset.corpus), passages: dataset.corpus.passages.length },
    pseudonymization: { enabled: pseudonymizer.enabled, termCount: pseudonymizer.termCount, termsSha256: pseudonymizer.termsSha256, schemeVersion: pseudonymizer.schemeVersion },
    repetitions,
    recording: { file: recordingFile({ ...base, mode: input.mode }), sha256: serialized.sha256 },
    replayOf: replay ? replay.reportFile : null,
  });
  const report: Report = {
    format: 'mezq.evals.report.v1',
    manifest,
    metrics,
    comparisons,
    verdict,
    ignoredAdjudications: (adjudication?.entries ?? []).filter((e) => !applied.has(`${e.caseId}|${e.inputSha256}|${e.gapId}`)).length,
    cases: scores,
  };
  const path = await writeReport(input.outDir, report, serialized.text);
  return { path, report };
}