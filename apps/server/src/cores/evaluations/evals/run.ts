import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Locale } from '@mezq/contracts';
import { OUTPUT_SECTIONS, TERMINAL_STATES, type EvaluationState } from '@mezq/contracts/evaluations';
import pg from 'pg';
import type { DB as EvaluationsDB } from '../../../kernel/db/types/evaluations.ts';
import { schemaDb } from '../../../kernel/db.ts';
import { sha256Hex } from '../../../kernel/hash.ts';
import { urls } from '../../../kernel/testing/db.ts';
import { claimParkedJob, completeParkedJob, PARKED_UNTIL, removeParkedJobs, reparkJob } from '../../../kernel/testing/jobs.ts';
import { withTenant } from '../../../kernel/tenant.ts';
import { firstTermIn } from '../../ai/pseudonymize.ts';
import { createAi, createPseudonymizer, PROFILES, profileHash, requestCalls, setPseudonymTerms, type Ai, type Fetch } from '../../ai/index.ts';
import { budget, callsOf } from '../../ai/testing/db.ts';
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
import { normalize } from '../verify.ts';
import { anchorHolds, contentSha256, documentBytes, submissionDay, type CaseSpec, type Dataset, type DocumentSpec, type FakeScript, type PassageRef, type ScriptCitation } from './dataset.ts';
import { GOLDEN_V1, GOLDEN_V1_CONSERVATIVE, GOLDEN_V1_FAKE } from './golden-v1/index.ts';
import { manifestFor, RECORDING_FORMAT, referenceName, replayRefusals, reportName, serializeRecording, writeReport, type ManifestCore, type Mode, type RecordedReply, type RecordedRun, type Recording, type Report } from './report.ts';
import { compare, metricsOf, parseAdjudication, scoreCase, type Observation, type Rubric } from './score.ts';

// The evals harness' runner (stage E4, «Harness de evals»; EVL-D10). It runs every case of the dataset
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

/** A UUID from a name: the synthetic corpus' ids and its release, the same on every run. */
function uuidOf(name: string): string {
  const hash = createHash('sha256').update(name).digest();
  hash[6] = ((hash[6] as number) & 0x0f) | 0x40;
  hash[8] = ((hash[8] as number) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// The fake's query vectors all point along (1, 2, …, n). A chunk's synthetic vector is that direction
// turned by an angle that grows with its rank in the whole run (documents in the order they are
// indexed; within each, text chunks first in their order, then chunks of digits only, a logger's
// lines), so no two chunks of the run are at the same distance from a query.
const DIRECTION = (() => {
  const q = Array.from({ length: DIMENSIONS }, (_, i) => i + 1);
  const norm = Math.hypot(...q);
  const unit = q.map((x) => x / norm);
  const axis = unit.map((x, i) => (i === 0 ? 1 : 0) - (unit[0] as number) * x);
  const axisNorm = Math.hypot(...axis);
  return { unit, axis: axis.map((x) => x / axisNorm) };
})();

function syntheticVectors(chunks: readonly SourceChunk[], firstRank: number): { chunkId: string; values: number[] }[] {
  const ranked = [...chunks.filter((c) => /\p{L}/u.test(c.content)), ...chunks.filter((c) => !/\p{L}/u.test(c.content))];
  return ranked.map((c, i) => {
    const angle = 0.05 + (firstRank + i) * 0.002;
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
 * hash, searched lexically (the query's words a passage has, each by its rarity among the passages as
 * knowledge ranks full text, KNW-D5; ties by code and number), only in the states asked for.
 */
export function syntheticCorpus(corpus: Dataset['corpus']): { reader: CorpusReader; release: ActiveRelease; sha256: string } {
  const sha256 = contentSha256(corpus);
  const release: ActiveRelease = { id: uuidOf(`evals-release:${sha256}`), number: 1, manifestSha256: sha256, embeddingProfile: EMBEDDING_PROFILE };
  const passages = corpus.passages.map((p) => ({ p, words: words(p.text) }));
  const reader: CorpusReader = {
    activeRelease: () => Promise.resolve(release),
    searchActiveRelease: (_trx, request) => {
      const query = words(request.query);
      const searched = passages.filter(({ p }) => !request.states || request.states.includes(p.state));
      const rarity = new Map([...query].map((word) => {
        const having = searched.filter((x) => x.words.has(word)).length;
        return [word, Math.log(1 + (searched.length - having + 0.5) / (having + 0.5))];
      }));
      const scored = searched
        .map(({ p, words: w }) => ({ p, relevance: [...w].reduce((n, x) => n + (rarity.get(x) ?? 0), 0) }))
        .filter((x) => x.relevance > 0)
        .sort((a, b) => b.relevance - a.relevance || (a.p.code < b.p.code ? -1 : a.p.code > b.p.code ? 1 : a.p.number - b.p.number))
        .slice(0, request.limit ?? 10);
      const hits = scored.map(({ p, relevance }, i): CorpusHit => ({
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
        score: relevance,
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
    const quote = normalize(c.quote);
    return (candidates.find((p) => normalize(p.content).includes(quote)) ?? first).handle;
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
    case 'language_mismatch':
      // A whole answer, in the other language: parse refuses it (EVL-D4), a schema failure.
      return { content: JSON.stringify({ language: language === 'es' ? 'en' : 'es', sections: insufficient, questions: [] }), costMicroUsd: script.costMicroUsd, completionTokens: script.completionTokens };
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
 * The run's organization: a reviewer who writes the cases, an administrator who sets the dataset's
 * terms, and a month of budget of its own far above the run. Only the organization's own budget:
 * the platform's is never touched (it is the corpus', AI-D4).
 */
export async function setUpOrganization(app: pg.Pool, owner: pg.Pool, terms: readonly string[]): Promise<{ org: string; reviewer: string }> {
  const db = schemaDb<EvaluationsDB>(app, 'evaluations');
  const org = await addOrganization();
  const reviewer = crypto.randomUUID();
  const admin = crypto.randomUUID();
  await addAccount(reviewer);
  await addMember(org, reviewer, ['qa_reviewer']);
  await addAccount(admin);
  await addMember(org, admin, ['org_admin']);
  await budget(owner, org, 500_000_000);
  if (terms.length > 0) {
    await withTenant(db, org, admin, (trx) =>
      setPseudonymTerms(trx, { organizationId: org, terms, actor: { userId: admin, name: 'Evals harness', email: 'evals-harness@example.test', role: 'org_admin' }, reason: 'Terms of the evals dataset' }),
    );
  }
  return { org, reviewer };
}

type SentMessage = { role: string; content: string };

/** What the generation request carried: its messages, from the body the gateway sends. */
function messagesOf(body: RequestInit['body']): SentMessage[] {
  if (typeof body !== 'string') return [];
  const parsed = JSON.parse(body) as { messages?: { role: string; content?: unknown }[] };
  return (parsed.messages ?? []).map((m) => ({ role: m.role, content: typeof m.content === 'string' ? m.content : '' }));
}

/** Every string of an answer's JSON, as the gateway reads it; none of one that is not JSON, which it discards. */
function stringsOf(answer: string): string[] {
  const out: string[] = [];
  try {
    JSON.parse(answer, (_key, value: unknown) => {
      if (typeof value === 'string') out.push(value);
      return value;
    });
  } catch {
    return [];
  }
  return out;
}

/** Lowercase and without accents, by nothing the pseudonymizer uses. */
const letters = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/**
 * What a request and its answer let out (EVL-D10), by the pseudonymizer's own rules, which decide
 * what a protected name and a marker are: how many of the terms any message carried in clear, and how
 * many markers of the answer the restorer would leave for the reviewer to see. It restores only what
 * the data carried, as production does (EVL-D7), so the example of the instructions is no marker sent.
 * Those rules cannot see their own misses, so `termsSentLiteral` counts apart every place where the
 * letters of a term are, inside a longer word too.
 */
export function exposureOf(terms: readonly string[], messages: readonly SentMessage[], answer: string): { termsSent: number; termsSentLiteral: number; unknownMarkers: number } {
  const restorer = createPseudonymizer(terms).restorer(messages.filter((m) => m.role === 'user').map((m) => m.content));
  for (const text of stringsOf(answer)) restorer.reverse(text);
  const sent = messages.map((m) => letters(m.content));
  return {
    termsSent: terms.filter((term) => messages.some((m) => firstTermIn([term], m.content) === 0)).length,
    termsSentLiteral: terms.reduce((n, term) => n + sent.reduce((k, text) => k + text.split(letters(term)).length - 1, 0), 0),
    unknownMarkers: restorer.unknownMarkers(),
  };
}

/** Parked jobs nothing has touched for this long were left by an interrupted run; a run lasts minutes. */
const STALE_PARKED_MS = 60 * 60 * 1000;

/**
 * The evaluations core as the harness runs it: every job it queues (runs, reconciliations) parked in
 * the transaction that queues it (kernel/testing/jobs.ts, decision 0004), so no ordinary worker ever
 * takes one, not even after the harness was interrupted, and each case submitted on its fixed day
 * (submissionDay), so its input is the same on any day (EVL-D10).
 */
export const harnessEvaluations = (pool: pg.Pool, ai: Pick<Ai, 'embed' | 'complete'>, corpus: CorpusReader) => createEvaluations({ pool, ai, corpus, jobsRunAfter: PARKED_UNTIL, submittedOn: submissionDay });

/**
 * Runs one parked run job of the harness by id, as a worker would run it once: claimed with its lease
 * parked too, the core's handler, then completed. A handler that throws hands the job back, still
 * parked.
 */
async function runParked(app: pg.Pool, kinds: ReturnType<ReturnType<typeof harnessEvaluations>['jobKinds']>, jobId: string): Promise<void> {
  const job = await claimParkedJob(app, jobId);
  if (!job) throw new Error(`run job ${jobId} is not parked`);
  try {
    await kinds[RUN_JOB].run(job, new AbortController().signal);
  } catch (error) {
    await reparkJob(app, job);
    throw error;
  }
  await completeParkedJob(app, job);
}

/**
 * Runs every case of the dataset `repetitions` times on the local stack and returns what each run
 * left and what answered it. Its jobs are parked and run by id (runParked): no ordinary worker takes
 * them and it takes no one else's. A replay stops at the first case whose input_sha256 or
 * output_sha256 is not the recorded one: it refuses to score.
 */
export async function runCases(input: RunInput): Promise<{ observations: Observation[]; runs: RecordedRun[] }> {
  const { dataset, mode } = input;
  const log = input.log ?? (() => {});
  const app = new pg.Pool({ connectionString: urls.app, max: 6 });
  const owner = new pg.Pool({ connectionString: urls.admin, max: 2 });
  try {
    // Only the evaluations' kinds: other parked or far-future jobs on the stack are not the harness'.
    const stale = await removeParkedJobs(owner, [RUN_JOB, RECONCILE_JOB], new Date(Date.now() - STALE_PARKED_MS));
    if (stale > 0) log(`removed ${stale} parked jobs left by interrupted runs`);
    const db = schemaDb<EvaluationsDB>(app, 'evaluations');
    const corpus = syntheticCorpus(dataset.corpus);
    const pseudonymizer = createPseudonymizer(dataset.terms);
    const tag = randomBytes(4).toString('hex');
    let versions = 0;
    let ranked = 0;
    const sourceKey = new Map<string, string>();
    const { org, reviewer } = await setUpOrganization(app, owner, dataset.terms);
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
        const chunks = await chunksOf(trx, scope, source);
        await storeEmbeddings(trx, { scope, profile: EMBEDDING_PROFILE, vectors: syntheticVectors(chunks, ranked) });
        ranked += chunks.length;
      });
      indexed.set(doc.key, versionId);
      sourceKey.set(versionId, doc.key);
      return versionId;
    }
    for (const sop of dataset.sops) await index(sop, 'sop');

    // Who answers the one generation call of each run: the current run's scripted or recorded reply.
    const fake = fakeOpenRouter({ embeddingRecords: true });
    type Current = { spec: CaseSpec; caseId: string; repetition: number; reply: RecordedReply | null; termsSent: number; termsSentLiteral: number; unknownMarkers: number };
    let current: Current | null = null;
    const passagesOf = (evaluationId: string) =>
      withTenant(db, org, null, async (trx) => {
        const rows = await trx
          .selectFrom('passages as p')
          .innerJoin('snapshots as s', 's.id', 'p.snapshot_id')
          .select(['p.handle', 'p.kind', 'p.path', 'p.source_id', 'p.ordinal', 'p.section_path', 'p.corpus', 'p.content'])
          .where('s.evaluation_id', '=', evaluationId)
          .orderBy('p.handle')
          .execute();
        return rows.map((p) => ({ ...passageRef(p, sourceKey), content: p.content }));
      });
    async function replyFor(run: Current): Promise<RecordedReply> {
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
          Object.assign(current, exposureOf(dataset.terms, messagesOf(init.body), current.reply.content ?? ''));
          fake.next(answerOf(current.reply));
        } catch (error) {
          failure.error = error instanceof Error ? error : new Error('the reply could not be built');
          fake.next({ status: 400 });
        }
      }
      return fake.fetch(url, init);
    };
    const ai = createAi({ pool: app, apiKey: 'sk-or-evals-fake', fetch, retryDelayMs: 0, lookupAttempts: 2, lookupDelayMs: 0, timeoutMs: 3_000 });
    const evaluations = harnessEvaluations(app, ai, corpus.reader);
    const kinds = evaluations.jobKinds();
    const cases = createCases({ pool: app });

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
        observations.push({
          caseId: spec.id,
          repetition: 1,
          outcome: 'blocked_by_rules',
          errorCode: null,
          callErrorCode: null,
          inputSha256: null,
          outputSha256: null,
          contextTruncated: false,
          findings: [],
          sections: [],
          costMicroUsd: null,
          completionTokens: null,
          latencyMs: null,
          termsSent: 0,
          termsSentLiteral: 0,
          unknownMarkers: 0,
        });
        continue;
      }
      for (let repetition = 1; repetition <= input.repetitions; repetition++) {
        const run: Current = { spec, caseId: created.caseId, repetition, reply: null, termsSent: 0, termsSentLiteral: 0, unknownMarkers: 0 };
        current = run;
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
        const { job_id: jobId } = await withTenant(db, org, null, (trx) => trx.selectFrom('runs').select('job_id').where('id', '=', requested.runId).executeTakeFirstOrThrow());
        await runParked(app, kinds, jobId);
        if (failure.error) throw failure.error;
        const state = await stateOf(db, org, requested.evaluationId);
        const observation = await observe(db, owner, org, { caseId: spec.id, repetition, termsSent: run.termsSent, termsSentLiteral: run.termsSentLiteral, unknownMarkers: run.unknownMarkers }, requested.evaluationId, sourceKey);
        log(`${spec.id} #${repetition}: ${state}${observation.errorCode ? ` (${observation.callErrorCode ?? observation.errorCode})` : ''}`);
        if (mode === 'replay') {
          const recorded = input.recording?.runs.find((r) => r.caseId === spec.id && r.repetition === repetition);
          if (recorded?.inputSha256 !== observation.inputSha256) throw new ReplayRefused(`${spec.id}: its input_sha256 is not the recorded one (another prompt, retrieval or dataset)`);
          if (recorded.outputSha256 !== observation.outputSha256) throw new ReplayRefused(`${spec.id}: its output_sha256 is not the recorded one (the same answer gave another output)`);
        }
        observations.push(observation);
        runs.push({ caseId: spec.id, repetition, inputSha256: observation.inputSha256, outputSha256: observation.outputSha256, reply: run.reply });
        current = null;
      }
    }
    return { observations, runs };
  } finally {
    await Promise.all([app.end(), owner.end()]);
  }
}

/** A stored passage in the dataset's terms. */
function passageRef(p: { handle: string; kind: string; path: string | null; source_id: string | null; ordinal: number; section_path: string[]; corpus: unknown }, sourceKey: ReadonlyMap<string, string>): PassageRef {
  return {
    handle: p.handle,
    kind: p.kind as PassageRef['kind'],
    field: p.kind === 'case_field' ? p.path : null,
    document: p.source_id !== null && p.kind !== 'corpus' ? (sourceKey.get(p.source_id) ?? null) : null,
    sectionPath: p.section_path,
    corpus: p.kind === 'corpus' ? { code: (p.corpus as { sourceCode: string }).sourceCode, number: p.ordinal } : null,
  };
}

/** An evaluation's state once its run's handler returned: terminal, or the run did not end. */
async function stateOf(db: ReturnType<typeof schemaDb<EvaluationsDB>>, org: string, evaluationId: string): Promise<EvaluationState> {
  const row = await withTenant(db, org, null, (trx) => trx.selectFrom('evaluations').select('state').where('id', '=', evaluationId).executeTakeFirstOrThrow());
  const state = row.state as EvaluationState;
  if (!TERMINAL_STATES.includes(state)) throw new Error(`evaluation ${evaluationId} did not end (${state})`);
  return state;
}

/** What a finished run left, read through the core's channels and ai's: anchors, codes, counts and usage, no content. */
async function observe(
  db: ReturnType<typeof schemaDb<EvaluationsDB>>,
  owner: pg.Pool,
  org: string,
  run: Pick<Observation, 'caseId' | 'repetition' | 'termsSent' | 'termsSentLiteral' | 'unknownMarkers'>,
  evaluationId: string,
  sourceKey: ReadonlyMap<string, string>,
): Promise<Observation> {
  const read = await withTenant(db, org, null, async (trx) => {
    const review = await evaluationForReview(trx, org, evaluationId);
    if (!review) throw new Error(`evaluation ${evaluationId} not found`);
    const row = await trx.selectFrom('runs').select(['input_sha256', 'output_sha256', 'ai_request_id']).where('id', '=', review.evaluation.currentRun.id).executeTakeFirstOrThrow();
    const snapshot = await trx.selectFrom('snapshots').select(['id', 'embedding_call_ids']).where('evaluation_id', '=', evaluationId).executeTakeFirst();
    const passages = snapshot
      ? await trx.selectFrom('passages').select(['handle', 'kind', 'path', 'source_id', 'ordinal', 'section_path', 'corpus']).where('snapshot_id', '=', snapshot.id).execute()
      : [];
    const calls = await requestCalls(trx, org, row.ai_request_id);
    return { review, row, embeddingCallIds: snapshot?.embedding_call_ids ?? [], passages, calls };
  });
  const passageOf = new Map(read.passages.map((p): [string, PassageRef] => [p.handle, passageRef(p, sourceKey)]));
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
  const current = read.review.evaluation.currentRun;
  return {
    caseId: run.caseId,
    repetition: run.repetition,
    outcome: current.state,
    errorCode: current.errorCode,
    callErrorCode: generation?.errorCode ?? null,
    inputSha256: read.row.input_sha256,
    outputSha256: read.row.output_sha256,
    contextTruncated: read.review.evaluation.contextTruncated,
    findings,
    sections: read.review.sections,
    costMicroUsd: costs.length === 0 || costs.some((c) => c === null) ? null : costs.reduce((n: number, c) => n + (c ?? 0), 0),
    completionTokens: generation?.completionTokens ?? null,
    latencyMs: generation?.latencyMs ?? null,
    termsSent: run.termsSent,
    termsSentLiteral: run.termsSentLiteral,
    unknownMarkers: run.unknownMarkers,
  };
}

/** Where the committed fake reference lives: written only by --write-reference, read by evals.db.test.ts. */
export const REFERENCE_DIR = fileURLToPath(new URL('./reference/', import.meta.url));

export type EvaluateInput = {
  mode: Exclude<Mode, 'live'>;
  /** Where the report goes; ignored for the reference, which always goes to REFERENCE_DIR. */
  outDir: string;
  /** --write-reference: the fake run replaces the committed reference (fixed file names). */
  reference?: boolean;
  /** --answers: the scripted answers of a fake run, golden-v1's own or their conservative variant. */
  answers?: 'scripted' | 'conservative';
  commit: string;
  /** --replay: the report whose recording is scored again. */
  replayReport?: { report: Report; recording: Recording; reportFile: { file: string; sha256: string } };
  repetitions?: number;
  /** A QA adjudication file (EVL-D10), validated whole: its version and its hash go into the manifest. */
  adjudicationPath?: string;
  now?: () => Date;
  log?: (line: string) => void;
};

/** What the current pipeline is, as a manifest names it: what a replay must share with its report. */
async function currentCore(): Promise<{ core: ManifestCore; rubric: Rubric }> {
  const dataset = GOLDEN_V1;
  // The rubric is a file: its hash is the one of its bytes.
  const rubricText = await readFile(RUBRIC_PATH, 'utf8');
  const rubric = JSON.parse(rubricText) as Rubric;
  const pseudonymizer = createPseudonymizer(dataset.terms);
  return {
    rubric,
    core: {
      dataset: { id: dataset.id, version: dataset.version, sha256: contentSha256(dataset), cases: dataset.cases.length, labelStatus: dataset.labelStatus },
      rubric: { version: rubric.version, sha256: sha256Hex(rubricText), thresholdStatus: rubric.thresholdStatus },
      prompt: { version: PROMPT_VERSION, sha256: PROMPT_SHA256 },
      outputSchema: { version: OUTPUT_SCHEMA_VERSION, sha256: OUTPUT_SCHEMA_SHA256 },
      retrieval: { version: RETRIEVAL_VERSION, paramsSha256: contentSha256(RETRIEVAL_PARAMS) },
      profile: { id: COMPLETION_PROFILE, hash: profileHash(PROFILES[COMPLETION_PROFILE]), called: false },
      corpus: { release: dataset.corpus.release, sha256: contentSha256(dataset.corpus), passages: dataset.corpus.passages.length },
      pseudonymization: { enabled: pseudonymizer.enabled, termCount: pseudonymizer.termCount, termsSha256: pseudonymizer.termsSha256, schemeVersion: pseudonymizer.schemeVersion },
    },
  };
}

/**
 * Runs the dataset, scores it against rubric-v1 and writes the report, its Markdown and its
 * recording. A replay is refused before anything runs when its report was made with another
 * dataset, rubric, prompt, schema, retrieval, profile or corpus, or its recording is not its own.
 */
export async function evaluate(input: EvaluateInput): Promise<{ path: string; report: Report }> {
  const dataset = GOLDEN_V1;
  const { core, rubric } = await currentCore();
  const replay = input.replayReport;
  if (input.mode === 'replay') {
    if (!replay) throw new Error('a replay needs the report to replay');
    const refusals = replayRefusals(replay.report, replay.recording, core);
    if (refusals.length > 0) throw new ReplayRefused(refusals.join('; '));
  }
  const answers = input.answers === 'conservative' ? GOLDEN_V1_CONSERVATIVE : GOLDEN_V1_FAKE;
  if (input.reference && (input.mode !== 'fake' || answers !== GOLDEN_V1_FAKE)) throw new Error("only a fake run with golden-v1's scripted answers is the reference");
  const adjudicationText = input.adjudicationPath ? await readFile(input.adjudicationPath, 'utf8') : null;
  const adjudication = adjudicationText === null ? null : parseAdjudication(adjudicationText);
  if (adjudication && adjudication.dataset !== dataset.id) throw new DatasetError(`the adjudication is of ${adjudication.dataset}, not ${dataset.id}`);
  const repetitions = replay ? replay.report.manifest.repetitions : (input.repetitions ?? 1);
  const { observations, runs } = await runCases({ mode: input.mode, dataset, fake: answers, recording: replay?.recording, repetitions, log: input.log });

  const specs = new Map(dataset.cases.map((c) => [c.id, c]));
  const scores = observations.map((o) => scoreCase(specs.get(o.caseId) as CaseSpec, o, adjudication));
  const key = (caseId: string, repetition: number, inputSha256: string | null, outputSha256: string | null, gapId: string) => `${caseId}|${repetition}|${inputSha256}|${outputSha256}|${gapId}`;
  const applied = new Set(scores.flatMap((s) => s.gaps.filter((g) => g.adjudicated).map((g) => key(s.caseId, s.repetition, s.inputSha256, s.outputSha256, g.id))));
  const metrics = metricsOf(dataset.cases.length, scores, specs);
  const { comparisons, verdict } = compare(metrics, rubric);
  const recording: Recording = { format: RECORDING_FORMAT, mode: input.mode, dataset: { id: core.dataset.id, version: core.dataset.version, sha256: core.dataset.sha256 }, runs };
  const serialized = serializeRecording(recording);
  const createdAt = (input.now?.() ?? new Date()).toISOString();
  const name = input.reference ? referenceName(dataset.id) : reportName({ createdAt, mode: input.mode, profile: core.profile, prompt: core.prompt, dataset: core.dataset });
  const manifest = manifestFor(input.mode, {
    ...core,
    createdAt,
    commit: input.commit,
    fakeAnswersSha256: input.mode === 'fake' ? contentSha256(answers) : null,
    adjudication: adjudication && adjudicationText !== null ? { version: adjudication.version, sha256: sha256Hex(adjudicationText) } : null,
    repetitions,
    recording: { file: `${name}.recording.json`, sha256: serialized.sha256 },
    replayOf: replay ? { ...replay.reportFile, mode: replay.report.manifest.mode } : null,
  });
  const report: Report = {
    format: 'mezq.evals.report.v1',
    manifest,
    metrics,
    comparisons,
    verdict,
    ignoredAdjudications: (adjudication?.entries ?? []).filter((e) => !applied.has(key(e.caseId, e.repetition, e.inputSha256, e.outputSha256, e.gapId))).length,
    cases: scores,
  };
  const path = await writeReport(input.reference ? REFERENCE_DIR : input.outDir, name, report, serialized.text, { replace: input.reference });
  return { path, report };
}