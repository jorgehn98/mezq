import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { CaseContentV1, RuleId } from '@mezq/contracts/cases';
import type { OutputSection } from '@mezq/contracts/evaluations';
import type { Transaction } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DB as EvaluationsDB } from '../../kernel/db/types/evaluations.ts';
import { schemaDb } from '../../kernel/db.ts';
import type { ClaimedJob } from '../../kernel/jobs/queue.ts';
import { startJobWorker, type JobKind } from '../../kernel/jobs/worker.ts';
import { createObjectStore } from '../../kernel/storage.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { localClamd } from '../../kernel/testing/clamd.ts';
import { claimJob, expireLease, jobRowIsFree, jobsOf, makeDue, PARKED_UNTIL, reconcileJobFailures, removeJobsOf, takeableJobs } from '../../kernel/testing/jobs.ts';
import { urls } from '../../kernel/testing/db.ts';
import { localStorageConfig } from '../../kernel/testing/local-db.ts';
import { PROFILES, profileHash, setPseudonymTerms } from '../ai/index.ts';
import { ageDispatched, budget, callsOf, fakeAi, platformBudget, termOfEarlierRules } from '../ai/testing/db.ts';
import { streamEvents } from '../audit/testing.ts';
import { createCases } from '../cases/index.ts';
import { SYNTHETIC_CASES } from '../cases/rules/fixtures.ts';
import { holdCase, transition } from '../cases/testing.ts';
import type { ActiveRelease, CorpusHit } from '../corpus/index.ts';
import { createDocuments, SCAN_JOB } from '../documents/index.ts';
import { addVersion } from '../documents/testing.ts';
import { addAccount } from '../identity/testing.ts';
import { extractTxt } from '../knowledge/extract/txt.ts';
import { chunksOf, DIMENSIONS, ingest, search, storeEmbeddings } from '../knowledge/index.ts';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { addMember, addOrganization, holdOrganization } from '../organizations/testing.ts';
import { ATTEMPT_IN_FLIGHT_MS, COMPLETION_PROFILE, RECONCILE_AFTER_MS } from './actions.ts';
import { OUTPUT_SCHEMA_SHA256, OUTPUT_SCHEMA_VERSION } from './output.ts';
import { PROMPT_SHA256, PROMPT_VERSION } from './prompt.ts';
import { queriesFor } from './queries.ts';
import { frozenUnderAnotherScheme, queuedByAnotherRelease } from './testing.ts';
import {
  createEvaluations,
  evaluationForReview,
  evaluationManifest,
  listEvaluations,
  PASSAGE_PAGE_MAX,
  passagesByIds,
  RECONCILE_JOB,
  RUN_JOB,
  snapshotPassages,
  verifyQuote,
  type CorpusReader,
  type Evaluations,
} from './index.ts';

// The evaluations core on the local stack as mezq_app (stage E4, SC-11, SC-12; EVL-D1, EVL-D8):
// requests and their idempotency, the snapshot frozen with its passages copied, the dispatch fence
// with its token, the one generation call on the fake OpenRouter, citations, findings, the case's
// mark, audit events without content, reruns and the reconciliation of ai.calls, the lanes of the
// workers, isolation and immutability. Each test makes its own organization, and its workers,
// claims and failure reconciliations take only that organization's jobs (ClaimScope, decision
// 0004): another's, of a test running at the same time or of the evals harness, are never touched. The corpus is
// one active release for the whole platform, activated by corpus.db.test.ts in parallel, so each
// test passes its own reader (EVL-D8); corpus search itself is tested there.

vi.setConfig({ testTimeout: 90_000 });

/**
 * What the context's child process does instead, by the case's title: a task of kernel/testing that
 * ends a real child, so the code of its death is the kernel's own. The other cases build their context.
 */
const crashes = vi.hoisted(() => new Map<string, string>());
vi.mock('../../kernel/isolate.ts', async (original) => {
  const real = await original<typeof import('../../kernel/isolate.ts')>();
  const runInProcess: typeof real.runInProcess = (task, input, limits, signal) => {
    const crash = crashes.get((input as { plan?: { content: CaseContentV1 } }).plan?.content.header.title ?? '');
    return crash
      ? real.runInProcess(new URL('../../kernel/testing/isolate-tasks.ts', import.meta.url), { task: crash }, { ...limits, memoryMb: 64 }, signal)
      : real.runInProcess(task, input, limits, signal);
  };
  return { ...real, runInProcess };
});

const app = new pg.Pool({ connectionString: urls.app, max: 8 });
const owner = new pg.Pool({ connectionString: urls.admin, max: 4 });
/** The organizations of this file. */
const organizations: string[] = [];
beforeAll(() => platformBudget(owner));
// Many tests end with a job of theirs still to run. A development server with a real OpenRouter key on
// this database would take it and pay for it, so none stays. Only this file's: evals.db.test.ts, at the
// same time, keeps one due on purpose. What a test never runs is parked from the start (setup).
afterAll(async () => {
  try {
    await removeJobsOf(owner, organizations);
    expect(await takeableJobs(owner, [RUN_JOB, RECONCILE_JOB], organizations)).toEqual([]);
  } finally {
    await Promise.all([app.end(), owner.end()]);
  }
});
const db = schemaDb<EvaluationsDB>(app, 'evaluations');
const cases = createCases({ pool: app });
const ctx = { ip: '192.0.2.1', requestId: 'req-evaluations' };
const PROFILE = 'embedding-titan-v2-1024';
const base = SYNTHETIC_CASES.find((c) => c.id === 'es-minor-complete')?.input.content as CaseContentV1;
/** A human root cause without systemic causes ruled out: the non-blocking rule human_root_cause fails, a rule finding. */
const CONTENT: CaseContentV1 = { ...base, investigation: { ...base.investigation, rootCauseCategory: 'human' } };
// From the content: event.description is the fourth text field, so its passage is P004 (EVL-D2).
const DESCRIPTION_QUOTE = 'se ven 12 cajas con el número de lote impreso';
const REPORT = [
  'Informe de desviación DESV-2026-031.',
  'Durante el cambio de formato de la línea 2 no se limpió el cabezal de impresión y doce cajas salieron con el lote ilegible.',
  'La causa fue la falta de un paso de limpieza del cabezal en la lista de comprobación del cambio de formato.',
].join('\n\n');
const SOP = 'PNT de acondicionamiento.\n\nEn cada cambio de formato se limpia el cabezal de impresión de la etiquetadora antes de arrancar el lote.';
const CORPUS_TEXT = 'An appropriate level of root cause analysis is applied during the investigation of deviations and corrective actions follow.';

/** Every query's vector on the fake points this way ((n + 1)(i + 1) / 10⁶): a chunk stored with it is nearest to all of them. */
const QUERY_DIRECTION = Array.from({ length: DIMENSIONS }, (_, i) => (i + 1) / 1e6);
const AXIS = Array.from({ length: DIMENSIONS }, (_, i) => (i === 0 ? 1 : 0));

/** Stores a version's text in knowledge, as extraction would, with a vector for each chunk so every search finds them. */
async function indexText(organizationId: string, versionId: string, text: string, values: number[] = AXIS, pagesWithoutText: number[] = []): Promise<void> {
  await withTenant(db, organizationId, null, async (trx) => {
    const source = { kind: 'document_version', id: versionId };
    await ingest(trx, { scope: { organizationId }, source, title: 'texto.txt', extraction: { ...extractTxt(Buffer.from(text, 'utf8'), 'document'), ...(pagesWithoutText.length > 0 ? { status: 'with_gaps', pagesWithoutText } : {}) } });
    const chunks = await chunksOf(trx, { organizationId }, source);
    await storeEmbeddings(trx, { scope: { organizationId }, profile: PROFILE, vectors: chunks.map((c) => ({ chunkId: c.chunkId, values })) });
  });
}

/** An organization with a reviewer and an administrator, 10 USD of budget, a deviation report and a current SOP, and a case submitted with them. */
async function world(options: { content?: CaseContentV1; report?: { text: string; vector: number[]; pagesWithoutText?: number[] }; prepare?: (org: string) => Promise<{ role: 'evidence'; evidenceKind: 'other'; versionId: string }[]> } = {}) {
  const org = await addOrganization();
  organizations.push(org);
  const reviewer = randomUUID();
  const admin = randomUUID();
  await addAccount(reviewer);
  await addMember(org, reviewer, ['qa_reviewer']);
  await addAccount(admin);
  await addMember(org, admin, ['org_admin']);
  await budget(owner, org, 10_000_000);
  const report = await addVersion(org, { state: 'indexed', name: 'informe.txt' });
  await indexText(org, report.versionId, options.report?.text ?? REPORT, options.report?.vector, options.report?.pagesWithoutText);
  const sop = await addVersion(org, { state: 'indexed', kind: 'sop', name: 'PNT-ACO-002.txt' });
  await indexText(org, sop.versionId, SOP);
  const extra = (await options.prepare?.(org)) ?? [];
  const actor = { userId: reviewer, name: 'Rita Revisora', email: 'rita@example.test' };
  const created = await cases.create(actor, org, { content: options.content ?? CONTENT, documents: [{ role: 'deviation_report', versionId: report.versionId }, ...extra] }, ctx);
  if (typeof created === 'string') throw new Error(created);
  const submitted = await cases.submit(actor, org, created.caseId, { expectedHeadRevisionId: created.revisionId }, ctx);
  if (typeof submitted === 'string' || submitted.outcome !== 'submitted') throw new Error('not submitted');
  const request = (input: { key?: string; reason?: string | null } = {}) => ({ organizationId: org, caseId: created.caseId, revisionId: created.revisionId, idempotencyKey: input.key ?? randomUUID(), reason: input.reason ?? null, actor, ctx });
  return { org, reviewer, admin, actor, caseId: created.caseId, revisionId: created.revisionId, report, sop, request };
}
type World = Awaited<ReturnType<typeof world>>;

const RELEASE: ActiveRelease = { id: randomUUID(), number: 7, manifestSha256: 'a'.repeat(64), embeddingProfile: PROFILE };
const CORPUS_VERSION = randomUUID();

/** A corpus reader with one active release and two items, one current and one superseded; it records the states asked for. */
function corpusReader(release: ActiveRelease | null = RELEASE) {
  const asked: (readonly string[] | undefined)[] = [];
  const hit = (ordinal: number, state: CorpusHit['state']): CorpusHit => ({
    chunkId: `00000000-0000-4000-8000-${String(ordinal).padStart(12, '0')}`,
    sourceKind: 'corpus_version',
    sourceId: CORPUS_VERSION,
    ordinal,
    content: state === 'current' ? CORPUS_TEXT : 'A superseded text that never enters the context of an evaluation.',
    sectionPath: ['1.4'],
    pageStart: 1,
    pageEnd: 1,
    pageLabelStart: '1',
    pageLabelEnd: '1',
    paragraphStart: 1,
    paragraphEnd: 1,
    charStart: 0,
    charEnd: 100,
    score: 1 / 61,
    textRank: null,
    vectorRank: 1,
    sourceCode: 'test-ch1',
    sourceTitle: 'Synthetic GMP guide',
    edition: 'Test edition',
    language: 'en',
    state,
    licence: 'cc-by-4.0',
    attribution: '© Synthetic for tests',
  });
  const reader: CorpusReader = {
    activeRelease: () => Promise.resolve(release ?? undefined),
    searchActiveRelease: (_trx, request) => {
      asked.push(request.states);
      if (!release) return Promise.resolve(undefined);
      const hits = [hit(1, 'current'), hit(2, 'superseded')].filter((h) => !request.states || request.states.includes(h.state));
      return Promise.resolve({ release, hits });
    },
  };
  return { reader, asked };
}

/** The core on a fake OpenRouter whose embeddings verify their route. `parked`: what it queues is for no worker, not even if the run is interrupted (PARKED_UNTIL). */
function setup(options: { reader?: CorpusReader; timeoutMs?: number; parked?: boolean } = {}) {
  const { fake, ai } = fakeAi(app, options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}, { embeddingRecords: true });
  const evaluations = createEvaluations({ pool: app, ai, corpus: options.reader ?? corpusReader().reader, ...(options.parked ? { jobsRunAfter: PARKED_UNTIL } : {}) });
  return { fake, ai, evaluations };
}

/** A worker of the core's kinds for one organization only. */
const laneWorker = (evaluations: Evaluations, organizationId: string, options: { leaseMs?: number; heartbeatMs?: number } = {}) =>
  startJobWorker(app, evaluations.jobKinds(), { idleMs: 20, organizationId, ...options });

/** The organization's administration replaces its terms to pseudonymize. */
const changeTerms = (w: World, terms: string[]) =>
  withTenant(db, w.org, w.admin, (trx) => setPseudonymTerms(trx, { organizationId: w.org, terms, actor: { userId: w.admin, name: 'Ada', email: 'ada@example.test', role: 'org_admin' }, reason: 'Nombres internos' }));

const TERMINAL = ['completed', 'failed', 'outcome_unknown'];

async function evaluationRow(evaluationId: string) {
  const { rows } = await owner.query<{ state: string; current_run_id: string }>('select state, current_run_id from evaluations.evaluations where id = $1', [evaluationId]);
  return rows[0];
}

async function runRow(runId: string) {
  const { rows } = await owner.query<{ state: string; error_code: string | null; dispatch_token: string | null; number: number; ai_request_id: string; counts: Record<string, number> | null; input_sha256: string | null }>(
    'select state, error_code, dispatch_token, number, ai_request_id, counts, input_sha256 from evaluations.runs where id = $1',
    [runId],
  );
  return rows[0];
}

/** Runs the organization's evaluation jobs on a worker of their own until the evaluation is finished. */
async function settle(evaluations: Evaluations, organizationId: string, evaluationId: string) {
  const worker = laneWorker(evaluations, organizationId);
  try {
    for (let tries = 0; tries < 600; tries++) {
      const row = await evaluationRow(evaluationId);
      if (row && TERMINAL.includes(row.state)) return row;
      await sleep(50);
    }
    throw new Error(`the evaluation did not finish: ${(await evaluationRow(evaluationId))?.state}`);
  } finally {
    await worker.stop();
  }
}

/** Waits a bounded time for `check`. */
async function until(check: () => Promise<boolean>, what: string) {
  for (let tries = 0; tries < 400; tries++) {
    if (await check()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Claims the run job of this organization, waiting a bounded time for one to be due. */
async function claimFor(organizationId: string, leaseMs: number): Promise<ClaimedJob> {
  for (let tries = 0; tries < 50; tries++) {
    const job = await claimJob(app, RUN_JOB, leaseMs, organizationId);
    if (job) return job;
    await sleep(20);
  }
  throw new Error('no run job of this organization');
}

/** Waits until `n` backends wait behind the backend `pid` (a row lock a test holds), directly or behind another waiter. */
async function blockedBy(pid: number, n: number): Promise<void> {
  await until(async () => {
    const { rows } = await owner.query<{ n: number }>(
      `with recursive waiting(pid) as (
         select a.pid from pg_stat_activity a where $1 = any(pg_blocking_pids(a.pid))
         union
         select a.pid from pg_stat_activity a join waiting w on w.pid = any(pg_blocking_pids(a.pid))
       ) select count(*)::int as n from waiting`,
      [pid],
    );
    return (rows[0]?.n ?? 0) >= n;
  }, `${n} waiting behind ${pid}`);
}

/** Holds a row of the evaluations schema locked from another connection until `end()`, which the test calls in a finally. */
async function holdRow(table: 'evaluations' | 'runs', id: string) {
  const client = new pg.Client({ connectionString: urls.admin });
  await client.connect();
  const pid = (await client.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]?.pid as number;
  await client.query('begin');
  await client.query(`select id from evaluations.${table} where id = $1 for update`, [id]);
  return {
    pid,
    async end() {
      await client.query('commit');
      await client.end();
    },
  };
}

/** An evaluation whose first run ended outcome_unknown (the generation hung past the gateway's timeout), frozen. */
async function unknownEvaluation(w: World) {
  const first = setup({ timeoutMs: 500 });
  first.fake.next({}, { hang: true });
  const requested = await first.evaluations.request(w.request());
  if (typeof requested === 'string') throw new Error(requested);
  expect(await settle(first.evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'outcome_unknown' });
  return { ...first, requested };
}

/** A lease no test outlives: the ones that lose it have it ended by hand, not by a short one that a slow machine lets run out too soon. */
const LEASE_MS = 60_000;

/** A run's job claimed and its handler started, its lease ended once dispatched, while it waits on the held chat. */
async function dispatchedByAStaleClaim(w: World, evaluations: Evaluations, runId: string) {
  const first = await claimFor(w.org, LEASE_MS);
  const late = evaluations.jobKinds()[RUN_JOB].run(first, new AbortController().signal);
  await until(async () => (await runRow(runId))?.state === 'dispatched', 'the dispatch');
  await expireLease(owner, first.id);
  return { first, late };
}

type Claim = { statement: string; citations: { ref: string; quote: string }[]; kind?: string; severity?: string; ruleRef?: RuleId | null };

/** An answer of mezq.evaluation.v1: sections with claims are assessed, the rest insufficient_evidence. */
function answer(language: 'es' | 'en', claims: Partial<Record<OutputSection, Claim[]>>, values: { proposed?: string; proposal?: string } = {}, questions: string[] = []): string {
  let n = 0;
  const list = (s: OutputSection) =>
    (claims[s] ?? []).map((c) => ({ id: `c${String(++n).padStart(2, '0')}`, kind: c.kind ?? 'gap', severity: c.severity ?? 'medium', statement: c.statement, citations: c.citations, ruleRef: c.ruleRef ?? null }));
  const status = (s: OutputSection) => ((claims[s]?.length ?? 0) > 0 ? 'assessed' : 'insufficient_evidence');
  return JSON.stringify({
    language,
    sections: {
      classification: { status: status('classification'), proposed: values.proposed ?? null, claims: list('classification') },
      impact: { status: status('impact'), claims: list('impact') },
      missingEvidence: { claims: list('missingEvidence') },
      contradictions: { claims: list('contradictions') },
      rootCause: { status: status('rootCause'), strength: null, claims: list('rootCause') },
      capa: { status: status('capa'), adequacy: null, claims: list('capa') },
      effectiveness: { status: status('effectiveness'), claims: list('effectiveness') },
      recommendation: { status: status('recommendation'), proposal: values.proposal ?? null, claims: list('recommendation') },
    },
    questions,
  });
}

/** A chat answer that waits until `release` and whose content may be written meanwhile, from the frozen snapshot. */
function heldAnswer() {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const scripted: { gate: Promise<void>; content: string } = { gate, content: '{}' };
  return { scripted, release: (content?: string) => ((scripted.content = content ?? scripted.content), open()) };
}

const chats = (fake: ReturnType<typeof setup>['fake']) => fake.inferences().filter((r) => r.url.endsWith('/chat/completions'));
const generations = async (org: string) => (await callsOf(owner, org)).filter((c) => c.consumer === 'evaluations.run');
const evaluationEvents = async (org: string) => (await streamEvents(org)).filter((e) => e.object_type === 'evaluation');

async function passagesOf(evaluationId: string) {
  const { rows } = await owner.query<{ id: string; handle: string; kind: string; content: string; sent: string; source_id: string | null; provenance: { source: string; textRank?: number | null }[] }>(
    'select p.id, p.handle, p.kind, p.content, p.sent, p.source_id, p.provenance from evaluations.passages p join evaluations.snapshots s on s.id = p.snapshot_id where s.evaluation_id = $1 order by p.handle',
    [evaluationId],
  );
  return rows;
}

async function caseState(w: World) {
  const detail = await cases.caseDetail(w.org, w.reviewer, w.caseId);
  return { state: detail?.state, evaluationInProgress: detail?.evaluationInProgress };
}

describe('an evaluation', () => {
  it('runs from the request to completed: rule and model findings, verified citations with their match, the case evaluated, events without content (SC-11)', async () => {
    const w = await world();
    const { reader, asked } = corpusReader();
    const { fake, evaluations } = setup({ reader });
    const held = heldAnswer();
    fake.next({}, held.scripted);
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    expect(requested).toMatchObject({ state: 'queued', created: true });
    expect(await caseState(w)).toEqual({ state: 'ready_for_evaluation', evaluationInProgress: true });

    const worker = laneWorker(evaluations, w.org);
    try {
      await until(async () => (await evaluationRow(requested.evaluationId))?.state === 'dispatched', 'the dispatch');
      // The answer cites what was frozen: the description, the linked report and the corpus.
      const passages = await passagesOf(requested.evaluationId);
      const report = passages.find((p) => p.kind === 'case_document') as (typeof passages)[number];
      const corpus = passages.find((p) => p.kind === 'corpus') as (typeof passages)[number];
      expect(passages.find((p) => p.handle === 'P004')?.content).toContain(DESCRIPTION_QUOTE);
      expect(report.source_id).toBe(w.report.versionId);
      expect(report.provenance).toEqual([{ source: 'full_document' }]);
      const sop = passages.filter((p) => p.kind === 'sop' && p.source_id === w.sop.versionId);
      expect(sop.length).toBeGreaterThan(0);
      // Found by its words too, not only by its vector: no passage holds every word of a query (KNW-D5).
      expect(sop.some((p) => p.provenance.some((x) => typeof x.textRank === 'number'))).toBe(true);
      // Only current corpus items were asked for, and only they entered.
      expect(asked.every((s) => JSON.stringify(s) === '["current"]')).toBe(true);
      expect(passages.filter((p) => p.kind === 'corpus').map((p) => p.content)).toEqual([CORPUS_TEXT]);
      held.release(
        answer(
          'es',
          {
            classification: [{ statement: 'La clasificación menor se apoya en que las cajas no salieron.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }],
            rootCause: [{ statement: 'El informe atribuye la causa a la limpieza del cabezal.', citations: [{ ref: report.handle, quote: 'no se limpió el cabezal de impresión' }], severity: 'high', ruleRef: 'human_root_cause' }],
            capa: [{ statement: 'La guía pide análisis de causa raíz.', citations: [{ ref: corpus.handle, quote: 'root cause analysis is applied during the investigation' }] }],
            recommendation: [{ statement: 'Lista para que QA decida.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }],
          },
          { proposed: 'minor', proposal: 'complete_for_qa_decision' },
          ['¿Se revisó el cabezal de las otras líneas?'],
        ),
      );
      await until(async () => (await evaluationRow(requested.evaluationId))?.state === 'completed', 'the completion');
    } finally {
      await worker.stop();
    }

    const review = await withTenant(db, w.org, w.reviewer, (trx) => evaluationForReview(trx, w.org, requested.evaluationId));
    expect(review?.evaluation).toMatchObject({ state: 'completed', corpusReleaseNumber: 7, contextTruncated: false, currentRun: { number: 1, state: 'completed', counts: { claims: 4, citations: 4, verifiedCitations: 4, downgradedClaims: 0, ruleFindings: 1 } } });
    const findings = review?.findings ?? [];
    expect(findings[0]).toMatchObject({ origin: 'rule', section: 'root_cause', statement: null, ruleRef: { ruleId: 'human_root_cause' }, aiGenerated: false, support: 'supported' });
    expect(findings[0]?.messageKey).toBeTypeOf('string');
    expect(findings.slice(1).map((f) => [f.origin, f.section, f.support, f.aiGenerated])).toEqual([
      ['model', 'classification', 'supported', true],
      ['model', 'root_cause', 'supported', true],
      ['model', 'capa', 'supported', true],
      ['model', 'recommendation', 'supported', true],
    ]);
    // Each verified quote's match is its place in the passage's clear content.
    for (const f of findings.slice(1)) {
      for (const c of f.citations) {
        const passage = review?.passages.find((p) => p.handle === c.passageHandle);
        expect(c.verified).toBe(true);
        expect(passage && c.match && passage.content.slice(c.match.start, c.match.end)).toBe(c.quote);
      }
    }
    expect(review?.sections.find((s) => s.section === 'recommendation')).toEqual({ section: 'recommendation', status: 'assessed', value: 'complete_for_qa_decision' });
    // It proposes the case is complete beside a claim of its own of high severity: kept, and said.
    expect(review?.recommendationConflict).toBe(true);
    expect(review?.questions).toEqual(['¿Se revisó el cabezal de las otras líneas?']);
    expect(await caseState(w)).toEqual({ state: 'evaluated', evaluationInProgress: false });

    // One generation call, under the run's request id; nothing in the body is a term (none set).
    const run = await runRow(requested.runId);
    expect((await generations(w.org)).map((c) => [c.request_id, c.status])).toEqual([[run?.ai_request_id, 'succeeded']]);
    const manifest = await withTenant(db, w.org, w.reviewer, (trx) => evaluationManifest(trx, w.org, requested.evaluationId));
    expect(manifest).toMatchObject({ snapshot: { corpusRelease: { id: RELEASE.id, number: 7 }, pseudonymization: { enabled: false, termCount: 0 } }, runs: [{ number: 1, calls: [{ status: 'succeeded' }] }] });
    expect(manifest?.costMicroUsd).toBeGreaterThan(0);

    const events = await evaluationEvents(w.org);
    expect(events.map((e) => [e.action, e.actor_role])).toEqual([
      ['evaluations.evaluation.requested', 'qa_reviewer'],
      ['evaluations.evaluation.completed', 'system'],
    ]);
    const { rows: stored } = await owner.query<{ output_sha256: string }>('select output_sha256 from evaluations.runs where id = $1', [requested.runId]);
    expect(events[1]?.new_values).toMatchObject({ run_id: requested.runId, claims: 4, verified_citations: 4, downgraded_claims: 0, rule_findings: 1, output_sha256: stored[0]?.output_sha256 });
    const audit = JSON.stringify(events);
    for (const text of ['cajas', 'cabezal', 'Etiqueta', 'root cause analysis', 'QA decida']) expect(audit).not.toContain(text);
    expect(chats(fake)).toHaveLength(1);
  });

  it('is one with the same key, even twice at once: one job, one generation call; the key for another case is key_reused (SC-11)', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    fake.next({}, { content: answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) });
    const key = randomUUID();
    const [a, b] = await Promise.all([evaluations.request(w.request({ key })), evaluations.request(w.request({ key }))]);
    if (typeof a === 'string' || typeof b === 'string') throw new Error(`${JSON.stringify(a)} ${JSON.stringify(b)}`);
    expect(a.evaluationId).toBe(b.evaluationId);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(await jobsOf(app, RUN_JOB, a.runId)).toHaveLength(1);
    expect((await owner.query('select count(*)::int as n from evaluations.runs where evaluation_id = $1', [a.evaluationId])).rows[0]).toEqual({ n: 1 });
    await settle(evaluations, w.org, a.evaluationId);
    // Asked again afterwards: the same evaluation, finished, and nothing new.
    expect(await evaluations.request(w.request({ key }))).toEqual({ evaluationId: a.evaluationId, runId: a.runId, state: 'completed', created: false });
    expect(await generations(w.org)).toHaveLength(1);
    expect(chats(fake)).toHaveLength(1);
    const other = await world();
    expect(await evaluations.request({ ...w.request({ key }), caseId: other.caseId })).toBe('key_reused');
    expect((await owner.query('select count(*)::int as n from evaluations.evaluations where organization_id = $1', [w.org])).rows[0]).toEqual({ n: 1 });
  });

  it('ends outcome_unknown when its job is claimed again while dispatched, without a second call; a valid late answer is then dropped (SC-12)', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    const held = heldAnswer();
    fake.next({}, held.scripted);
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    // The first claim's handler sends the call and waits on it past its lease, as a worker cut off would.
    const { first, late } = await dispatchedByAStaleClaim(w, evaluations, requested.runId);
    const second = await claimFor(w.org, 60_000);
    expect(second).toMatchObject({ id: first.id, attempt: 2 });
    await evaluations.jobKinds()[RUN_JOB].run(second, new AbortController().signal);
    const ended = await runRow(requested.runId);
    expect(ended).toMatchObject({ state: 'outcome_unknown', error_code: 'outcome_unknown' });
    expect(await caseState(w)).toEqual({ state: 'ready_for_evaluation', evaluationInProgress: false });
    expect(chats(fake)).toHaveLength(1);

    // The provider answers at last, validly and in time for the gateway: the run is no longer dispatched under its token.
    held.release(answer('es', { classification: [{ statement: 'Tarde.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }));
    await late;
    expect((await generations(w.org)).map((c) => c.status)).toEqual(['succeeded']);
    expect(await runRow(requested.runId)).toEqual(ended);
    expect(await evaluationRow(requested.evaluationId)).toMatchObject({ state: 'outcome_unknown' });
    expect((await owner.query('select count(*)::int as n from evaluations.findings where run_id = $1', [requested.runId])).rows[0]).toEqual({ n: 0 });
    expect(chats(fake)).toHaveLength(1);
    expect((await evaluationEvents(w.org)).map((e) => e.action)).toEqual(['evaluations.evaluation.requested', 'evaluations.evaluation.outcome_unknown']);
  });

  it('keeps the valid answer of the claim that dispatched, even past its lease, when it arrives before the current claim runs: one call, completed', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    const held = heldAnswer();
    fake.next({}, held.scripted);
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    const { late } = await dispatchedByAStaleClaim(w, evaluations, requested.runId);
    // The job changes owner, but the new claim's handler has not run yet when the answer arrives.
    const second = await claimFor(w.org, 60_000);
    held.release(answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }));
    await late;
    const completed = await runRow(requested.runId);
    expect(completed).toMatchObject({ state: 'completed' });
    expect(await caseState(w)).toEqual({ state: 'evaluated', evaluationInProgress: false });
    await evaluations.jobKinds()[RUN_JOB].run(second, new AbortController().signal);
    expect(await runRow(requested.runId)).toEqual(completed);
    expect(chats(fake)).toHaveLength(1);
    expect(await jobsOf(app, RECONCILE_JOB, requested.runId)).toEqual([]);
    expect((await evaluationEvents(w.org)).map((e) => e.action)).toEqual(['evaluations.evaluation.requested', 'evaluations.evaluation.completed']);
  });

  it('leaves no code on the job when a worker’s claim that lost its lease fails with claim_lost', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    const embedding = heldAnswer();
    const chat = heldAnswer();
    fake.next(embedding.scripted, {}, chat.scripted);
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    // A worker whose lease runs out while its handler waits for the query vectors (no heartbeat in time).
    const kinds = evaluations.jobKinds();
    let settled!: Promise<unknown>;
    const handlers: Record<string, JobKind> = {
      [RUN_JOB]: {
        run: (job, signal) => {
          const running = kinds[RUN_JOB].run(job, signal);
          settled = running.then(() => 'succeeded', (error: unknown) => error);
          return running;
        },
        onFailure: () => Promise.resolve(),
      },
    };
    const worker = startJobWorker(app, handlers, { leaseMs: LEASE_MS, heartbeatMs: LEASE_MS, idleMs: 20, organizationId: w.org });
    try {
      await until(() => Promise.resolve(fake.inferences().length === 1), 'the first embedding');
      await expireLease(owner, (await jobsOf(app, RUN_JOB, requested.runId))[0]?.id as string);
      const b = evaluations.jobKinds()[RUN_JOB].run(await claimFor(w.org, 60_000), new AbortController().signal);
      await until(async () => (await runRow(requested.runId))?.state === 'dispatched', 'the dispatch');
      embedding.release();
      expect(await settled).toMatchObject({ code: 'claim_lost', retryable: true });
      await worker.stop();
      // The worker's failure needed the old token: the job is still the current claim's, without a code.
      expect(await jobsOf(app, RUN_JOB, requested.runId)).toMatchObject([{ state: 'running', attempts: 2, lastErrorCode: null }]);
      chat.release(answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }));
      await b;
      expect(await runRow(requested.runId)).toMatchObject({ state: 'completed' });
    } finally {
      await worker.stop();
    }
  });
  it('queues the reconciliation of an unknown run for when no attempt can be in flight, and it settles the attempts still dispatched (SC-12)', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    const held = heldAnswer();
    fake.next({}, held.scripted);
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    const { late } = await dispatchedByAStaleClaim(w, evaluations, requested.runId);
    await evaluations.jobKinds()[RUN_JOB].run(await claimFor(w.org, 60_000), new AbortController().signal);
    const run = await runRow(requested.runId);
    const { rows } = await owner.query<{ dispatched_at: Date }>('select dispatched_at from evaluations.runs where id = $1', [requested.runId]);
    const [reconcile] = await jobsOf(app, RECONCILE_JOB, requested.runId);
    expect(reconcile).toMatchObject({ organizationId: w.org, state: 'queued' });
    expect((reconcile?.runAfter.getTime() ?? 0) - (rows[0]?.dispatched_at.getTime() ?? 0)).toBe(RECONCILE_AFTER_MS);
    expect((await generations(w.org)).map((c) => c.status)).toEqual(['dispatched']);

    // Time passes: the job is due and the attempt was reserved longer ago than any attempt lasts.
    await makeDue(app, reconcile?.id as string);
    await ageDispatched(owner, run?.ai_request_id as string, ATTEMPT_IN_FLIGHT_MS + 1_000);
    const worker = laneWorker(evaluations, w.org);
    try {
      await until(async () => (await jobsOf(app, RECONCILE_JOB, requested.runId))[0]?.state === 'succeeded', 'the reconciliation');
    } finally {
      await worker.stop();
    }
    expect((await generations(w.org)).map((c) => [c.status, c.error_code])).toEqual([['outcome_unknown', 'abandoned']]);
    // The late answer can no longer settle it.
    held.release(answer('es', { classification: [{ statement: 'Tarde.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }));
    await late;
    expect((await generations(w.org)).map((c) => [c.status, c.error_code])).toEqual([['outcome_unknown', 'abandoned']]);
    expect(await runRow(requested.runId)).toMatchObject({ state: 'outcome_unknown' });
  });

  it('reconciles only attempts that can no longer be in flight: a recent reservation is kept, and its own answer settles it', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    const held = heldAnswer();
    fake.next({}, held.scripted);
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    const { late } = await dispatchedByAStaleClaim(w, evaluations, requested.runId);
    await evaluations.jobKinds()[RUN_JOB].run(await claimFor(w.org, 60_000), new AbortController().signal);
    const [reconcile] = await jobsOf(app, RECONCILE_JOB, requested.runId);
    // Run early, while the attempt is still newer than any attempt can last: it stays dispatched.
    await makeDue(app, reconcile?.id as string);
    const worker = laneWorker(evaluations, w.org);
    try {
      await until(async () => (await jobsOf(app, RECONCILE_JOB, requested.runId))[0]?.state === 'succeeded', 'the reconciliation');
    } finally {
      await worker.stop();
    }
    expect((await generations(w.org)).map((c) => [c.status, c.error_code])).toEqual([['dispatched', null]]);
    held.release(answer('es', { classification: [{ statement: 'Tarde.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }));
    await late;
    expect((await generations(w.org)).map((c) => c.status)).toEqual(['succeeded']);
    expect(await runRow(requested.runId)).toMatchObject({ state: 'outcome_unknown' });
  });
  it('lets the claim that owns the job finish when a claim that lost its lease gets its query vectors late: the late one writes nothing', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    const embedding = heldAnswer();
    const chat = heldAnswer();
    fake.next(embedding.scripted, {}, chat.scripted);
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    const run = evaluations.jobKinds()[RUN_JOB].run;
    // The first claim waits for its query vectors past its lease; the second freezes and dispatches.
    const first = await claimFor(w.org, LEASE_MS);
    const a = run(first, new AbortController().signal);
    await until(() => Promise.resolve(fake.inferences().length === 1), 'the first embedding');
    await expireLease(owner, first.id);
    const b = run(await claimFor(w.org, 60_000), new AbortController().signal);
    await until(async () => (await runRow(requested.runId))?.state === 'dispatched', 'the dispatch');
    const dispatched = await runRow(requested.runId);
    embedding.release();
    await expect(a).rejects.toMatchObject({ code: 'claim_lost', retryable: true });
    expect(await runRow(requested.runId)).toEqual(dispatched);
    expect(await caseState(w)).toEqual({ state: 'ready_for_evaluation', evaluationInProgress: true });
    chat.release(answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }));
    await b;
    expect(await runRow(requested.runId)).toMatchObject({ state: 'completed' });
    // The rule's finding and the model's.
    expect((await owner.query('select origin from evaluations.findings where run_id = $1 order by ordinal', [requested.runId])).rows).toEqual([{ origin: 'rule' }, { origin: 'model' }]);
    expect(await caseState(w)).toEqual({ state: 'evaluated', evaluationInProgress: false });
    expect(chats(fake)).toHaveLength(1);
    expect((await owner.query('select count(*)::int as n from evaluations.snapshots where evaluation_id = $1', [requested.evaluationId])).rows[0]).toEqual({ n: 1 });
  });

  it('a late failure of the query embeddings of a claim that lost its lease leaves alone the run the owning claim is still retrieving', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    const stale = heldAnswer();
    const owning = heldAnswer();
    // The first claim's embeddings will be refused (a 400) while the second still waits for its own.
    fake.next({ ...stale.scripted, status: 400 }, owning.scripted, { content: answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) });
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    const run = evaluations.jobKinds()[RUN_JOB].run;
    const first = await claimFor(w.org, LEASE_MS);
    const a = run(first, new AbortController().signal);
    await until(() => Promise.resolve(fake.inferences().length === 1), 'the first embedding');
    await expireLease(owner, first.id);
    const b = run(await claimFor(w.org, 60_000), new AbortController().signal);
    await until(() => Promise.resolve(fake.inferences().length === 2), 'the second embedding');
    const retrieving = await runRow(requested.runId);
    expect(retrieving).toMatchObject({ state: 'retrieving' });
    stale.release();
    await expect(a).rejects.toMatchObject({ code: 'claim_lost', retryable: true });
    expect(await runRow(requested.runId)).toEqual(retrieving);
    expect(await evaluationRow(requested.evaluationId)).toMatchObject({ state: 'retrieving' });
    expect(await caseState(w)).toEqual({ state: 'ready_for_evaluation', evaluationInProgress: true });
    owning.release();
    await b;
    expect(await runRow(requested.runId)).toMatchObject({ state: 'completed' });
    expect(await caseState(w)).toEqual({ state: 'evaluated', evaluationInProgress: false });
  });
  it('a late failure of the query embeddings of a claim that lost its lease leaves alone the run another claim dispatched', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    const embedding = heldAnswer();
    const chat = heldAnswer();
    // The first claim's embeddings will be refused (a 400), after the second claim dispatched.
    fake.next({ ...embedding.scripted, status: 400 }, {}, chat.scripted);
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    const run = evaluations.jobKinds()[RUN_JOB].run;
    const first = await claimFor(w.org, LEASE_MS);
    const a = run(first, new AbortController().signal);
    await until(() => Promise.resolve(fake.inferences().length === 1), 'the first embedding');
    await expireLease(owner, first.id);
    const b = run(await claimFor(w.org, 60_000), new AbortController().signal);
    await until(async () => (await runRow(requested.runId))?.state === 'dispatched', 'the dispatch');
    const dispatched = await runRow(requested.runId);
    embedding.release();
    await expect(a).rejects.toMatchObject({ code: 'claim_lost', retryable: true });
    expect(await runRow(requested.runId)).toEqual(dispatched);
    expect(await caseState(w)).toEqual({ state: 'ready_for_evaluation', evaluationInProgress: true });
    chat.release(answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }));
    await b;
    expect(await runRow(requested.runId)).toMatchObject({ state: 'completed' });
    expect(await caseState(w)).toEqual({ state: 'evaluated', evaluationInProgress: false });
  });

  it('ends outcome_unknown through onFailure when its last lease ran out while dispatched, once, with the reconciliation queued', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    const held = heldAnswer();
    fake.next({}, held.scripted);
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    const { late } = await dispatchedByAStaleClaim(w, evaluations, requested.runId);
    for (const attempt of [2, 3]) {
      expect(await claimFor(w.org, 1)).toMatchObject({ attempt });
      await sleep(20);
    }
    await claimJob(app, RUN_JOB, 1, w.org);
    const onFailure = evaluations.jobKinds()[RUN_JOB].onFailure;
    await reconcileJobFailures(app, RUN_JOB, onFailure, w.org);
    expect(await runRow(requested.runId)).toMatchObject({ state: 'outcome_unknown', error_code: 'outcome_unknown' });
    expect(await caseState(w)).toEqual({ state: 'ready_for_evaluation', evaluationInProgress: false });
    expect(await jobsOf(app, RECONCILE_JOB, requested.runId)).toHaveLength(1);
    // Delivered again: nothing changes.
    const [job] = await jobsOf(app, RUN_JOB, requested.runId);
    await onFailure({ id: job?.id as string, kind: RUN_JOB, organizationId: w.org, subjectId: requested.runId, state: 'dead', code: 'lease_expired' });
    expect((await evaluationEvents(w.org)).map((e) => e.action)).toEqual(['evaluations.evaluation.requested', 'evaluations.evaluation.outcome_unknown']);
    expect(await jobsOf(app, RECONCILE_JOB, requested.runId)).toHaveLength(1);
    held.release(answer('es', { classification: [{ statement: 'Tarde.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }));
    await late;
    expect(chats(fake)).toHaveLength(1);
    expect(await runRow(requested.runId)).toMatchObject({ state: 'outcome_unknown' });
  });
  it('fails lease_expired when its last lease ran out before the dispatch, and the case is unmarked', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    // Three claims whose handler never ran, each lease left to run out.
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect(await claimFor(w.org, 1)).toMatchObject({ attempt });
      await sleep(20);
    }
    await claimJob(app, RUN_JOB, 1, w.org);
    await reconcileJobFailures(app, RUN_JOB, evaluations.jobKinds()[RUN_JOB].onFailure, w.org);
    expect(await runRow(requested.runId)).toMatchObject({ state: 'failed', error_code: 'lease_expired' });
    expect(await evaluationRow(requested.evaluationId)).toMatchObject({ state: 'failed' });
    expect(await caseState(w)).toEqual({ state: 'ready_for_evaluation', evaluationInProgress: false });
    expect(fake.inferences()).toHaveLength(0);
    expect((await evaluationEvents(w.org)).at(-1)?.new_values).toMatchObject({ state: 'failed', error_code: 'lease_expired' });
  });

  it('is refused with budget_exhausted before anything is created, and fails budget_exhausted without a generation call when the month runs out meanwhile (SC-12)', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    await budget(owner, w.org, 1_000_000);
    expect(await evaluations.request(w.request())).toBe('budget_exhausted');
    expect((await owner.query('select count(*)::int as n from evaluations.evaluations where organization_id = $1', [w.org])).rows[0]).toEqual({ n: 0 });
    expect(await caseState(w)).toEqual({ state: 'ready_for_evaluation', evaluationInProgress: false });

    await budget(owner, w.org, 10_000_000);
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    // Enough left for the query embeddings, not for the generation's reservation.
    await budget(owner, w.org, 5_000);
    await settle(evaluations, w.org, requested.evaluationId);
    expect(await runRow(requested.runId)).toMatchObject({ state: 'failed', error_code: 'budget_exhausted' });
    expect(await generations(w.org)).toEqual([]);
    expect(chats(fake)).toHaveLength(0);
    expect(await caseState(w)).toEqual({ state: 'ready_for_evaluation', evaluationInProgress: false });
    // A rerun is refused the same way, before a run is queued or the case marked.
    expect(await evaluations.rerun({ organizationId: w.org, evaluationId: requested.evaluationId, idempotencyKey: randomUUID(), reason: 'Otra vez', actor: w.actor, ctx })).toBe('budget_exhausted');
    expect((await owner.query('select count(*)::int as n from evaluations.runs where evaluation_id = $1', [requested.evaluationId])).rows[0]).toEqual({ n: 1 });
    expect(await caseState(w)).toEqual({ state: 'ready_for_evaluation', evaluationInProgress: false });
  });

  it('downgrades a claim whose quote is invented or names another passage: its section has insufficient evidence and no proposal (SC-11)', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    fake.next(
      {},
      {
        content: answer(
          'es',
          {
            classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }],
            recommendation: [
              { statement: 'Cita inventada.', citations: [{ ref: 'P004', quote: 'el lote fue liberado al mercado sin control' }] },
              { statement: 'Cita de otro pasaje.', citations: [{ ref: 'P001', quote: DESCRIPTION_QUOTE }, { ref: 'P999', quote: DESCRIPTION_QUOTE }] },
            ],
          },
          { proposed: 'minor', proposal: 'complete_for_qa_decision' },
        ),
      },
    );
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'completed' });
    const review = await withTenant(db, w.org, w.reviewer, (trx) => evaluationForReview(trx, w.org, requested.evaluationId));
    const model = review?.findings.filter((f) => f.origin === 'model') ?? [];
    expect(model.map((f) => [f.section, f.support, f.downgraded])).toEqual([
      ['classification', 'supported', false],
      ['recommendation', 'insufficient_evidence', true],
      ['recommendation', 'insufficient_evidence', true],
    ]);
    expect(model[2]?.citations.map((c) => [c.passageHandle, c.verified, c.match])).toEqual([
      ['P001', false, null],
      ['P999', false, null],
    ]);
    expect(review?.sections.find((s) => s.section === 'recommendation')).toEqual({ section: 'recommendation', status: 'insufficient_evidence', value: null });
    expect(review?.sections.find((s) => s.section === 'classification')).toEqual({ section: 'classification', status: 'assessed', value: 'minor' });
    expect(review?.evaluation.currentRun.counts).toMatchObject({ claims: 3, verifiedCitations: 1, downgradedClaims: 2 });
  });

  it('fails corpus_unavailable without an active release, before any call to ai', async () => {
    const w = await world();
    const { fake, evaluations } = setup({ reader: corpusReader(null).reader });
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'failed' });
    expect(await runRow(requested.runId)).toMatchObject({ state: 'failed', error_code: 'corpus_unavailable', dispatch_token: null });
    expect(await callsOf(owner, w.org)).toEqual([]);
    expect(fake.inferences()).toHaveLength(0);
    expect(await caseState(w)).toEqual({ state: 'ready_for_evaluation', evaluationInProgress: false });
  });

  it('marks context_truncated when a linked document is larger than the budget, its passages found by search within it even when a whole document ranks above them', async () => {
    // No word of the case, nor a digit: only its vectors find it, and the report's are nearer.
    const paragraph = 'Humidity logger reading within limits, warehouse aisle walked by the night guard, nothing unusual written down. ';
    // The report goes whole, in a dozen chunks or more, each stored nearest to every query.
    const sections = Array.from({ length: 14 }, (_, i) => `${i + 1}. Sección del informe sobre el cabezal y el cambio de formato. ${'El operario revisó la etiquetadora y anotó el lote afectado. '.repeat(30)}`);
    let large = '';
    const w = await world({
      report: { text: [REPORT, ...sections].join('\n\n'), vector: QUERY_DIRECTION },
      prepare: async (org) => {
        const version = await addVersion(org, { state: 'indexed', name: 'registro.txt' });
        await indexText(org, version.versionId, Array.from({ length: 1400 }, () => paragraph.repeat(4)).join('\n\n'));
        large = version.versionId;
        return [{ role: 'evidence', evidenceKind: 'other', versionId: version.versionId }];
      },
    });
    // Searched together with the evaluation's own queries, the report takes all ten best places.
    for (const query of queriesFor(CONTENT)) {
      const together = await withTenant(db, w.org, null, (trx) =>
        search(trx, { scope: { organizationId: w.org }, query: query.words, vector: { profile: PROFILE, values: QUERY_DIRECTION }, sourceIds: [w.report.versionId, large], limit: 10 }),
      );
      expect(together.map((h) => h.sourceId)).toEqual(Array.from({ length: 10 }, () => w.report.versionId));
    }
    const { fake, evaluations } = setup();
    fake.next({}, { content: answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) });
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'completed' });
    const { rows } = await owner.query<{ context_truncated: boolean; partial_documents: string[]; omitted_documents: string[] }>(
      'select context_truncated, partial_documents, omitted_documents from evaluations.snapshots where evaluation_id = $1',
      [requested.evaluationId],
    );
    expect(rows[0]).toEqual({ context_truncated: true, partial_documents: [large], omitted_documents: [] });
    const passages = await passagesOf(requested.evaluationId);
    const fromLarge = passages.filter((p) => p.source_id === large);
    expect(fromLarge.length).toBeGreaterThan(0);
    expect(fromLarge.every((p) => p.provenance.every((x) => x.source === 'search'))).toBe(true);
    // The report still went whole, and the request stayed under its ceiling.
    const report = passages.filter((p) => p.source_id === w.report.versionId);
    expect(report.length).toBeGreaterThan(10);
    expect(report.every((p) => p.provenance.every((x) => x.source === 'full_document'))).toBe(true);
    expect(Buffer.byteLength(chats(fake)[0]?.text ?? '', 'utf8')).toBeLessThanOrEqual(720_000);
    // The model is told: both documents are attached, and of one it reads excerpts only.
    const user = (chats(fake)[0]?.body as { messages: { content: string }[] }).messages[1]?.content;
    expect(user).toContain('- 1: deviation_report, entero\n- 2: evidence (other), parcial (solo fragmentos)\n');
    const listed = await evaluations.listEvaluations(w.org, w.reviewer, w.caseId);
    expect(listed[0]).toMatchObject({ contextTruncated: true, partialDocumentVersionIds: [large] });
    // And the page, which names each one.
    const read = (await evaluations.evaluationDetail(w.org, w.reviewer, requested.evaluationId))?.documents;
    expect(read?.map((d) => [d.versionId, d.entered]).sort()).toEqual([[large, 'partial'], [w.report.versionId, 'whole']].sort());
    expect(read?.find((d) => d.versionId === large)).toMatchObject({ name: 'registro.txt', number: 1, pagesWithoutText: [] });
  });
  it('names a linked document the model received nothing of: it did not fit and another took every place of the search', async () => {
    // Neither fits whole; of the two, the searches find only the one whose vectors are nearest to every query.
    const paragraph = 'Humidity logger reading within limits, warehouse aisle walked by the night guard, nothing unusual written down. ';
    const ids: string[] = [];
    const w = await world({
      prepare: async (org) => {
        for (const [name, vector] of [['hallado.txt', QUERY_DIRECTION], ['omitido.txt', AXIS]] as const) {
          const version = await addVersion(org, { state: 'indexed', name });
          await indexText(org, version.versionId, Array.from({ length: 1400 }, () => paragraph.repeat(4)).join('\n\n'), vector);
          ids.push(version.versionId);
        }
        return ids.map((versionId) => ({ role: 'evidence' as const, evidenceKind: 'other' as const, versionId }));
      },
    });
    const { evaluations, requested } = await unknownEvaluation(w);
    const read = (await evaluations.evaluationDetail(w.org, w.reviewer, requested.evaluationId))?.documents;
    expect(new Map(read?.map((d) => [d.name, d.entered]))).toEqual(new Map([['informe.txt', 'whole'], ['hallado.txt', 'partial'], ['omitido.txt', 'omitted']]));
    expect(read?.find((d) => d.entered === 'omitted')).toMatchObject({ versionId: ids[1], number: 1, pagesWithoutText: [] });
  });

  it('tells the model which linked document has pages without text, from the text it froze, and a rerun tells it again', async () => {
    // Page 2 of the report was scanned: its version may be submitted (extracted_with_gaps), and the rest of its text is there.
    const w = await world({ report: { text: REPORT, vector: AXIS, pagesWithoutText: [2] } });
    const { fake, requested } = await unknownEvaluation(w);
    const line = '- 1: deviation_report, con páginas sin texto (recibes el resto)\n';
    const user = (from: typeof fake) => (chats(from)[0]?.body as { messages: { content: string }[] }).messages[1]?.content;
    expect(user(fake)).toContain(line);
    const { rows } = await owner.query<{ documents: unknown }>("select sources -> 'documents' as documents from evaluations.snapshots where evaluation_id = $1", [requested.evaluationId]);
    expect(rows[0]?.documents).toEqual([expect.objectContaining({ versionId: w.report.versionId, pagesWithoutText: [2] })]);
    const detail = await setup().evaluations.evaluationDetail(w.org, w.reviewer, requested.evaluationId);
    expect(detail?.documents).toMatchObject([{ versionId: w.report.versionId, entered: 'whole', pagesWithoutText: [2] }]);
    // The rerun reads the snapshot, not the library.
    await indexText(w.org, w.report.versionId, `${REPORT}\n\nLa página 2, ya con texto.`);
    const again = setup();
    again.fake.next({ content: answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) });
    await again.evaluations.rerun({ organizationId: w.org, evaluationId: requested.evaluationId, idempotencyKey: randomUUID(), reason: 'Otra vez', actor: w.actor, ctx });
    expect(await settle(again.evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'completed' });
    expect(user(again.fake)).toBe(user(fake));
  });

  it('never supports a finding with a name the model put beside a marker, though restored it reads as a listed one', async () => {
    const w = await world({ report: { text: `${REPORT}\n\nGarcía López firmó el registro del lote afectado.`, vector: AXIS } });
    await changeTerms(w, ['Ana García', 'García López']);
    const { fake, evaluations } = setup();
    const chat = heldAnswer();
    fake.next({}, chat.scripted);
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    const settled = settle(evaluations, w.org, requested.evaluationId);
    await until(async () => (await runRow(requested.runId))?.state === 'dispatched', 'the dispatch');
    const report = (await passagesOf(requested.evaluationId)).find((p) => p.sent.includes('[[TERM-001]] firmó'));
    const cite = (statement: string, quote: string) => ({ statement, citations: [{ ref: report?.handle as string, quote }] });
    chat.release(answer('es', { impact: [cite('Firmó Ana.', 'Ana [[TERM-001]] firmó el registro del lote afectado'), cite('Firmó.', '[[TERM-001]] firmó el registro del lote afectado')] }));
    expect(await settled).toMatchObject({ state: 'completed' });
    const { rows } = await owner.query('select f.support, c.verified, c.quote from evaluations.findings f join evaluations.citations c on c.finding_id = f.id where f.run_id = $1 order by f.ordinal', [requested.runId]);
    expect(rows).toEqual([
      { support: 'insufficient_evidence', verified: false, quote: 'Ana García López firmó el registro del lote afectado' },
      { support: 'supported', verified: true, quote: 'García López firmó el registro del lote afectado' },
    ]);
  });

  it('fails pseudonym_terms_invalid before paying for anything with a list stored under earlier rules, and evaluates once it is corrected', async () => {
    const w = await world();
    await termOfEarlierRules(owner, w.org, 'Acondi\u200bcionamiento', w.admin);
    const { fake, evaluations } = setup();
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'failed' });
    expect(await runRow(requested.runId)).toMatchObject({ state: 'failed', error_code: 'pseudonym_terms_invalid', dispatch_token: null });
    expect(fake.inferences()).toHaveLength(0);
    expect(await caseState(w)).toEqual({ state: 'ready_for_evaluation', evaluationInProgress: false });
    await changeTerms(w, ['Acondicionamiento']);
    fake.next({}, { content: answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) });
    const fresh = await evaluations.request(w.request({ reason: 'Lista corregida' }));
    if (typeof fresh === 'string') throw new Error(fresh);
    expect(await settle(evaluations, w.org, fresh.evaluationId)).toMatchObject({ state: 'completed' });
    expect(chats(fake)[0]?.text).not.toContain('Acondicionamiento, línea');
  });

  it.each([
    ['aborts', 'abort', 1],
    ['runs out of heap', 'huge', 1],
    // From outside: the server's fault, not the case's, and the job tries again, three times at most.
    ['is killed by the host', 'killed', 3],
  ])('ends unavailable, without a generation call, when the process that builds the context %s, and can be run again', async (_how, task, attempts) => {
    const title = `Caso ${randomUUID()}`;
    const w = await world({ content: { ...CONTENT, header: { ...CONTENT.header, title } } });
    const { fake, evaluations } = setup();
    crashes.set(title, task);
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    const worker = laneWorker(evaluations, w.org);
    try {
      await until(async () => {
        // A retry waits its turn: here it is due at once.
        for (const job of await jobsOf(app, RUN_JOB, requested.runId)) if (job.state === 'queued') await makeDue(app, job.id);
        return (await runRow(requested.runId))?.state === 'failed';
      }, 'the failure');
    } finally {
      await worker.stop();
      crashes.delete(title);
    }
    expect(await runRow(requested.runId)).toMatchObject({ state: 'failed', error_code: 'unavailable', dispatch_token: null });
    expect(await jobsOf(app, RUN_JOB, requested.runId)).toEqual([expect.objectContaining({ attempts })]);
    expect(chats(fake)).toHaveLength(0);
    expect(await caseState(w)).toEqual({ state: 'ready_for_evaluation', evaluationInProgress: false });
    fake.next({}, { content: answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) });
    const again = await evaluations.rerun({ organizationId: w.org, evaluationId: requested.evaluationId, idempotencyKey: randomUUID(), reason: 'Otra vez', actor: w.actor, ctx });
    if (typeof again === 'string') throw new Error(again);
    expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'completed' });
  });

  describe('while it retrieves', () => {
    const ok = { content: answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) };
    /** The corpus reader, whose searches run `during` on the first of each retrieval: what happens while the context is being gathered. */
    function reader(during: (retrieval: number) => Promise<void>) {
      const { reader: plain } = corpusReader();
      let searches = 0;
      const each = queriesFor(CONTENT).length;
      const wrapped: CorpusReader = {
        ...plain,
        searchActiveRelease: async (trx, request) => {
          if (searches++ % each === 0) await during(Math.ceil(searches / each));
          return plain.searchActiveRelease(trx, request);
        },
      };
      return { reader: wrapped, retrievals: () => searches / each };
    }

    it('holds no lock on its job, whose heartbeat goes on however long it takes', async () => {
      const w = await world();
      let runId = '';
      let free: boolean | undefined;
      const slow = reader(async () => {
        free = await jobRowIsFree(owner, (await jobsOf(app, RUN_JOB, runId))[0]?.id as string);
      });
      const { fake, evaluations } = setup({ reader: slow.reader });
      fake.next({}, ok);
      const requested = await evaluations.request(w.request());
      if (typeof requested === 'string') throw new Error(requested);
      runId = requested.runId;
      expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'completed' });
      expect(free).toBe(true);
    });

    it.each([
      ['the terms', (w: World) => changeTerms(w, ['Acondicionamiento'])],
      ['the text of a linked document', (w: World) => indexText(w.org, w.report.versionId, `${REPORT}\n\nPárrafo nuevo.`)],
      ['the text of an SOP it quotes', (w: World) => indexText(w.org, w.sop.versionId, `${SOP}\n\nPárrafo nuevo.`)],
    ])('writes nothing it read before a change of %s: it retrieves again, with the vectors it has', async (_what, change) => {
      const w = await world();
      const changed = reader(async (n) => {
        if (n === 1) await change(w);
      });
      const { fake, evaluations } = setup({ reader: changed.reader });
      fake.next({}, ok);
      const requested = await evaluations.request(w.request());
      if (typeof requested === 'string') throw new Error(requested);
      expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'completed' });
      expect(changed.retrievals()).toBe(2);
      expect(fake.inferences().filter((r) => r.url.endsWith('/embeddings'))).toHaveLength(1);
      const passages = await passagesOf(requested.evaluationId);
      if (_what === 'the terms') expect(passages.some((p) => p.sent.includes('[[TERM-001]]'))).toBe(true);
      else expect(passages.some((p) => p.content.includes('Párrafo nuevo.'))).toBe(true);
    });

    it('does not wait for a library that is being loaded: an SOP added meanwhile changes nothing it read', async () => {
      const w = await world();
      const loading = reader(async () => {
        const added = await addVersion(w.org, { state: 'indexed', kind: 'sop', name: 'otro.txt' });
        await indexText(w.org, added.versionId, 'Otro procedimiento que llega mientras tanto.');
      });
      const { fake, evaluations } = setup({ reader: loading.reader });
      fake.next({}, ok);
      const requested = await evaluations.request(w.request());
      if (typeof requested === 'string') throw new Error(requested);
      expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'completed' });
      expect(loading.retrievals()).toBe(1);
    });

    it('a claim that lost its lease writes no snapshot', async () => {
      const w = await world();
      const slow = reader(() => expireLease(owner, first.id));
      const { fake, evaluations } = setup({ reader: slow.reader });
      fake.next({});
      const requested = await evaluations.request(w.request());
      if (typeof requested === 'string') throw new Error(requested);
      const first = await claimFor(w.org, LEASE_MS);
      await expect(evaluations.jobKinds()[RUN_JOB].run(first, new AbortController().signal)).rejects.toMatchObject({ code: 'claim_lost', retryable: true });
      expect((await owner.query('select id from evaluations.snapshots where evaluation_id = $1', [requested.evaluationId])).rows).toEqual([]);
      expect(await runRow(requested.runId)).toMatchObject({ state: 'retrieving' });
    });
  });

  it('sends no pseudonymized term to the model and restores them in what it stores; the snapshot keeps only their count and hash', async () => {
    const w = await world();
    const terms = ['Producto ficticio PF-210', 'Acondicionamiento'];
    await changeTerms(w, terms);
    const { fake, evaluations } = setup();
    // In marker order (longest first), the product is [[TERM-001]].
    fake.next({}, { content: answer('es', { impact: [{ statement: 'El producto [[TERM-001]] no salió de la planta.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) });
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'completed' });
    const body = chats(fake)[0]?.text.toLowerCase() ?? '';
    for (const term of terms) expect(body).not.toContain(term.toLowerCase());
    expect(body).toContain('[[term-001]]');
    const review = await withTenant(db, w.org, w.reviewer, (trx) => evaluationForReview(trx, w.org, requested.evaluationId));
    expect(review?.findings.find((f) => f.origin === 'model')?.statement).toBe('El producto Producto ficticio PF-210 no salió de la planta.');
    const { rows } = await owner.query<{ pseudonymization: Record<string, unknown> }>('select pseudonymization from evaluations.snapshots where evaluation_id = $1', [requested.evaluationId]);
    const { termsSha256, ...rest } = rows[0]?.pseudonymization ?? {};
    expect(rest).toEqual({ enabled: true, termCount: 2, schemeVersion: 'pseudonym-2' });
    // The same hash the change of the list recorded in the audit trail (AI-D8).
    const changed = (await streamEvents(w.org)).find((e) => e.action === 'ai.pseudonym_terms.changed');
    expect(termsSha256).toBe((changed?.new_values as { sha256: string } | null)?.sha256);
    expect(JSON.stringify(rows[0])).not.toContain('Acondicionamiento');
    // The passage keeps the clear text and what was sent.
    const area = (await passagesOf(requested.evaluationId)).find((p) => p.content.startsWith('Acondicionamiento'));
    expect(area?.sent).toBe('[[TERM-002]], línea 2');
  });
});

describe('a rerun', () => {
  it('runs an unknown evaluation again on the same snapshot with a reason; never without one, never a completed one', async () => {
    const w = await world();
    const { fake, evaluations } = setup({ timeoutMs: 500 });
    fake.next({}, { hang: true });
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'outcome_unknown' });
    const snapshot = async () => (await owner.query<{ id: string; snapshot_sha256: string }>('select id, snapshot_sha256 from evaluations.snapshots where evaluation_id = $1', [requested.evaluationId])).rows;
    const frozen = await snapshot();
    const passages = await passagesOf(requested.evaluationId);

    const rerun = (reason: string, key = randomUUID()) => evaluations.rerun({ organizationId: w.org, evaluationId: requested.evaluationId, idempotencyKey: key, reason, actor: w.actor, ctx });
    expect(await rerun('')).toBe('reason_required');
    fake.next({ content: answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) });
    const key = randomUUID();
    const second = await rerun('El proveedor no respondió', key);
    if (typeof second === 'string') throw new Error(second);
    expect(await rerun('El proveedor no respondió', key)).toEqual({ ...second, created: false });
    expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'completed', current_run_id: second.runId });
    expect(await runRow(second.runId)).toMatchObject({ number: 2, state: 'completed' });
    // The same snapshot and the same messages: no embedding, no retrieval, no new passages.
    expect(await snapshot()).toEqual(frozen);
    expect(await passagesOf(requested.evaluationId)).toEqual(passages);
    expect(fake.inferences().filter((r) => r.url.endsWith('/embeddings'))).toHaveLength(1);
    const [one, two] = chats(fake).map((r) => JSON.stringify((r.body as { messages: unknown }).messages));
    expect(two).toBe(one);
    const sent = sha256Hex(canonicalJson((chats(fake)[0]?.body as { messages: unknown }).messages));
    expect([(await runRow(requested.runId))?.input_sha256, (await runRow(second.runId))?.input_sha256]).toEqual([sent, sent]);
    expect(await rerun('Otra vez')).toBe('not_rerunnable');
    expect((await evaluationEvents(w.org)).map((e) => [e.action, e.reason])).toEqual([
      ['evaluations.evaluation.requested', null],
      ['evaluations.evaluation.outcome_unknown', null],
      ['evaluations.evaluation.rerun_requested', 'El proveedor no respondió'],
      ['evaluations.evaluation.completed', null],
    ]);
  });

  it('finishes what a suspension stopped before anything was sent, once the organization is active again', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    await (await holdOrganization(w.org, { status: 'suspended' })).end();
    const stopped = await settle(evaluations, w.org, requested.evaluationId);
    expect(stopped).toMatchObject({ state: 'failed' });
    expect(await runRow(stopped.current_run_id)).toMatchObject({ error_code: 'organization_suspended', dispatch_token: null });
    expect(fake.received).toEqual([]);
    const again = { ...w.request(), reason: 'Organización reactivada', evaluationId: requested.evaluationId };
    expect(await evaluations.rerun(again)).toBe('forbidden');
    await (await holdOrganization(w.org, { status: 'active' })).end();
    fake.next({}, { content: answer('es', {}) });
    expect(typeof (await evaluations.rerun(again))).toBe('object');
    expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'completed' });
  });

  it('with the same key twice at once makes one run', async () => {
    const w = await world();
    const { requested } = await unknownEvaluation(w);
    const { fake, evaluations } = setup();
    fake.next({ content: answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) });
    const key = randomUUID();
    const rerun = () => evaluations.rerun({ organizationId: w.org, evaluationId: requested.evaluationId, idempotencyKey: key, reason: 'El proveedor no respondió', actor: w.actor, ctx });
    // Both wait for the evaluation's row, then go one after the other.
    const lock = await holdRow('evaluations', requested.evaluationId);
    let both: Promise<[Awaited<ReturnType<typeof rerun>>, Awaited<ReturnType<typeof rerun>>]>;
    try {
      both = Promise.all([rerun(), rerun()]);
      await blockedBy(lock.pid, 2);
    } finally {
      await lock.end();
    }
    const [a, b] = await both;
    if (typeof a === 'string' || typeof b === 'string') throw new Error(`${JSON.stringify(a)} ${JSON.stringify(b)}`);
    expect(a.runId).toBe(b.runId);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect((await owner.query('select count(*)::int as n from evaluations.runs where evaluation_id = $1', [requested.evaluationId])).rows[0]).toEqual({ n: 2 });
    expect(await jobsOf(app, RUN_JOB, a.runId)).toHaveLength(1);
    expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'completed', current_run_id: a.runId });
    expect(chats(fake)).toHaveLength(1);
  });

  it('is refused as stale once the case was submitted again: that submission needs an evaluation of its own', async () => {
    const w = await world();
    const { evaluations } = setup({ reader: corpusReader(null).reader });
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'failed' });
    // Reopened and submitted again with the same head: another rule run.
    expect(await cases.reopen(w.actor, w.org, w.caseId, await transition(cases, w.org, w.caseId, 'Revisar la clasificación'), ctx)).toBe('done');
    const again = await cases.submit(w.actor, w.org, w.caseId, { expectedHeadRevisionId: w.revisionId }, ctx);
    expect(typeof again === 'object' && again.outcome).toBe('submitted');
    expect(await evaluations.rerun({ organizationId: w.org, evaluationId: requested.evaluationId, idempotencyKey: randomUUID(), reason: 'Otra vez', actor: w.actor, ctx })).toBe('stale');
    expect(await caseState(w)).toEqual({ state: 'ready_for_evaluation', evaluationInProgress: false });
    expect((await owner.query('select count(*)::int as n from evaluations.runs where evaluation_id = $1', [requested.evaluationId])).rows[0]).toEqual({ n: 1 });
    const fresh = await evaluations.request(w.request());
    expect(typeof fresh === 'object' && fresh.created).toBe(true);
    if (typeof fresh === 'object') await settle(evaluations, w.org, fresh.evaluationId);
  });

  it('is refused once a later evaluation of the same submission completed: the case does not go back to the older one', async () => {
    const w = await world();
    const failing = setup({ reader: corpusReader(null).reader }).evaluations;
    const older = await failing.request(w.request());
    if (typeof older === 'string') throw new Error(older);
    expect(await settle(failing, w.org, older.evaluationId)).toMatchObject({ state: 'failed' });
    const rerun = () => failing.rerun({ organizationId: w.org, evaluationId: older.evaluationId, idempotencyKey: randomUUID(), reason: 'Otra vez', actor: w.actor, ctx });
    const { evaluations, fake } = setup();
    fake.next({}, { content: answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) });
    const newer = await evaluations.request(w.request());
    if (typeof newer === 'string') throw new Error(newer);
    expect(await settle(evaluations, w.org, newer.evaluationId)).toMatchObject({ state: 'completed' });
    expect(await rerun()).toBe('not_rerunnable');
    expect(await caseState(w)).toEqual({ state: 'evaluated', evaluationInProgress: false });
    expect(await evaluationRow(older.evaluationId)).toMatchObject({ state: 'failed' });
    expect((await owner.query('select count(*)::int as n from evaluations.runs where evaluation_id = $1', [older.evaluationId])).rows[0]).toEqual({ n: 1 });
  });

  it('fails pseudonym_terms_changed without calling the model when the terms changed since the snapshot froze', async () => {
    const w = await world();
    const { requested } = await unknownEvaluation(w);
    await changeTerms(w, ['Acondicionamiento']);
    const { fake, evaluations } = setup();
    const rerun = await evaluations.rerun({ organizationId: w.org, evaluationId: requested.evaluationId, idempotencyKey: randomUUID(), reason: 'Otra vez', actor: w.actor, ctx });
    if (typeof rerun === 'string') throw new Error(rerun);
    expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'failed' });
    expect(await runRow(rerun.runId)).toMatchObject({ state: 'failed', error_code: 'pseudonym_terms_changed', dispatch_token: null });
    expect(fake.inferences()).toHaveLength(0);
    expect(await caseState(w)).toEqual({ state: 'ready_for_evaluation', evaluationInProgress: false });
  });
  it.each([
    ['that scheme may have left a term in clear', ['Acondicionamiento']],
    ['with no terms either, whose text lacks facts today’s prompt promises', []],
  ])('of a snapshot frozen under an earlier pseudonymization scheme sends nothing: %s', async (_why, terms) => {
    const w = await world();
    if (terms.length > 0) await changeTerms(w, terms);
    const { requested } = await unknownEvaluation(w);
    await frozenUnderAnotherScheme(requested.evaluationId);
    const { fake, evaluations } = setup();
    const rerun = await evaluations.rerun({ organizationId: w.org, evaluationId: requested.evaluationId, idempotencyKey: randomUUID(), reason: 'Otra vez', actor: w.actor, ctx });
    if (typeof rerun === 'string') throw new Error(rerun);
    await settle(evaluations, w.org, requested.evaluationId);
    expect(await runRow(rerun.runId)).toMatchObject({ state: 'failed', error_code: 'pseudonym_terms_changed', dispatch_token: null });
    expect(fake.inferences()).toHaveLength(0);
  });

  it('of an evaluated revision needs a reason and makes another evaluation with another snapshot; both are listed', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    const ok = { content: answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) };
    fake.next({}, ok);
    const first = await evaluations.request(w.request());
    if (typeof first === 'string') throw new Error(first);
    await settle(evaluations, w.org, first.evaluationId);
    expect(await caseState(w)).toEqual({ state: 'evaluated', evaluationInProgress: false });
    // Refused without a reason, and the case is not left marked.
    expect(await evaluations.request(w.request())).toBe('reason_required');
    expect(await caseState(w)).toEqual({ state: 'evaluated', evaluationInProgress: false });
    fake.next({}, ok);
    const second = await evaluations.request(w.request({ reason: 'Nueva versión del corpus' }));
    if (typeof second === 'string') throw new Error(second);
    await settle(evaluations, w.org, second.evaluationId);
    const { rows } = await owner.query<{ evaluation_id: string; snapshot_sha256: string }>('select evaluation_id, snapshot_sha256 from evaluations.snapshots where organization_id = $1', [w.org]);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.snapshot_sha256)).size).toBe(2);
    expect((await evaluations.listEvaluations(w.org, w.reviewer, w.caseId, w.revisionId)).map((e) => [e.id, e.state, e.reason])).toEqual([
      [second.evaluationId, 'completed', 'Nueva versión del corpus'],
      [first.evaluationId, 'completed', null],
    ]);
    expect((await evaluationEvents(w.org)).filter((e) => e.action.endsWith('requested')).map((e) => [e.action, e.reason])).toEqual([
      ['evaluations.evaluation.requested', null],
      ['evaluations.evaluation.reevaluation_requested', 'Nueva versión del corpus'],
    ]);
  });
});

describe('isolation and immutability', () => {
  it('another organization sees nothing; the frozen rows and a finished run refuse change, also from the tables’ owner', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    fake.next({}, { content: answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) });
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    await settle(evaluations, w.org, requested.evaluationId);

    const other = await world();
    expect(await withTenant(db, other.org, other.reviewer, (trx) => listEvaluations(trx, w.org, w.caseId))).toEqual([]);
    expect(await withTenant(db, other.org, other.reviewer, (trx) => evaluationForReview(trx, w.org, requested.evaluationId))).toBeUndefined();
    expect(await withTenant(db, other.org, other.reviewer, (trx) => verifyQuote(trx, w.org, requested.evaluationId, 'P004', DESCRIPTION_QUOTE))).toBeUndefined();
    for (const table of ['evaluations', 'snapshots', 'passages', 'runs', 'findings', 'citations'] as const) {
      expect(await withTenant(db, other.org, null, (trx) => trx.selectFrom(table).select('id').execute())).toEqual([]);
    }
    expect(await evaluations.rerun({ organizationId: other.org, evaluationId: requested.evaluationId, idempotencyKey: randomUUID(), reason: 'Ajeno', actor: other.actor, ctx })).toBe('not_found');
    // The citation rule for E5's manual findings, on the passage's clear text.
    expect(await withTenant(db, w.org, w.reviewer, (trx) => verifyQuote(trx, w.org, requested.evaluationId, 'P004', DESCRIPTION_QUOTE))).toMatchObject({ verified: true });
    expect(await withTenant(db, w.org, w.reviewer, (trx) => verifyQuote(trx, w.org, requested.evaluationId, 'P004', 'una frase que no está en el pasaje'))).toMatchObject({ verified: false, reason: 'not_found' });

    for (const table of ['snapshots', 'passages', 'findings', 'citations']) {
      await expect(owner.query(`update evaluations.${table} set organization_id = organization_id where organization_id = $1`, [w.org])).rejects.toThrow(/append-only/);
      await expect(owner.query(`delete from evaluations.${table} where organization_id = $1`, [w.org])).rejects.toThrow(/append-only/);
    }
    await expect(owner.query("update evaluations.runs set error_code = 'x' where id = $1", [requested.runId])).rejects.toThrow(/never changes/);
    await expect(owner.query('delete from evaluations.runs where id = $1', [requested.runId])).rejects.toThrow(/append-only/);
    await expect(owner.query('delete from evaluations.evaluations where id = $1', [requested.evaluationId])).rejects.toThrow(/append-only/);
    // The application may not even try.
    await expect(withTenant(db, w.org, null, (trx) => trx.updateTable('passages').set({ content: 'otro' }).where('organization_id', '=', w.org).execute())).rejects.toThrow(/permission denied/);
    await expect(withTenant(db, w.org, null, (trx) => trx.deleteFrom('findings').where('organization_id', '=', w.org).execute())).rejects.toThrow(/permission denied/);
  });
});

describe('what a run says it sent (EVL-D8)', () => {
  const versionsOf = async (runId: string) =>
    (await owner.query<Record<string, string | null>>('select profile_id, profile_hash, prompt_version, prompt_sha256, output_schema_version, output_schema_sha256, input_sha256 from evaluations.runs where id = $1', [runId])).rows[0];

  it('is what its dispatch sent, whatever release queued it: versions, their hashes and the hash of the messages, also in the manifest', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    fake.next({}, { content: answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) });
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    await queuedByAnotherRelease(requested.runId);
    expect(await versionsOf(requested.runId)).toMatchObject({ prompt_version: 'evaluation-0.9.0', input_sha256: null });
    expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'completed' });
    const input = sha256Hex(canonicalJson((chats(fake)[0]?.body as { messages: unknown }).messages));
    expect(await versionsOf(requested.runId)).toEqual({
      profile_id: COMPLETION_PROFILE,
      profile_hash: profileHash(PROFILES[COMPLETION_PROFILE]),
      prompt_version: PROMPT_VERSION,
      prompt_sha256: PROMPT_SHA256,
      output_schema_version: OUTPUT_SCHEMA_VERSION,
      output_schema_sha256: OUTPUT_SCHEMA_SHA256,
      input_sha256: input,
    });
    expect((await generations(w.org)).map((c) => c.prompt_version)).toEqual([PROMPT_VERSION]);
    const manifest = await withTenant(db, w.org, w.reviewer, (trx) => evaluationManifest(trx, w.org, requested.evaluationId));
    expect(manifest?.runs[0]).toMatchObject({ profile: { id: COMPLETION_PROFILE }, prompt: { version: PROMPT_VERSION, sha256: PROMPT_SHA256 }, inputSha256: input });
  });

  it('changes only in the move to dispatched, also for the tables’ owner', async () => {
    const w = await world();
    const { evaluations } = setup({ parked: true });
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    const { runId } = requested;
    const kept = /only when it is dispatched/;
    const back = /never goes back/;
    await expect(withTenant(db, w.org, null, (trx) => trx.updateTable('runs').set({ prompt_version: 'otra' }).where('id', '=', runId).execute())).rejects.toThrow(kept);
    await expect(withTenant(db, w.org, null, (trx) => trx.updateTable('runs').set({ state: 'retrieving', input_sha256: sha256Hex('x') }).where('id', '=', runId).execute())).rejects.toThrow(kept);
    await expect(owner.query("update evaluations.runs set profile_id = 'otro' where id = $1", [runId])).rejects.toThrow(kept);
    // Dispatched, they are settled: not even a second write in the same state.
    const dispatch = { state: 'dispatched', dispatch_token: randomUUID(), dispatched_at: new Date('2026-12-23T10:00:00Z'), prompt_version: 'al-despachar', input_sha256: sha256Hex('enviado') };
    await withTenant(db, w.org, null, (trx) => trx.updateTable('runs').set(dispatch).where('id', '=', runId).execute());
    await expect(owner.query("update evaluations.runs set prompt_version = 'después' where id = $1", [runId])).rejects.toThrow(kept);
    // Nor in two steps, going back first: neither the server's role nor the owner.
    for (const state of ['queued', 'retrieving'] as const) {
      await expect(withTenant(db, w.org, null, (trx) => trx.updateTable('runs').set({ state, dispatch_token: null }).where('id', '=', runId).execute())).rejects.toThrow(back);
      await expect(owner.query('update evaluations.runs set state = $2, dispatch_token = null where id = $1', [runId, state])).rejects.toThrow(back);
    }
    // Nor its token or instant, in the same state or as it ends.
    for (const set of ['dispatch_token = gen_random_uuid()', 'dispatched_at = now()', "input_sha256 = repeat('0', 64)", "state = 'failed', error_code = 'refused', finished_at = now(), dispatch_token = null"]) {
      await expect(owner.query(`update evaluations.runs set ${set} where id = $1`, [runId])).rejects.toThrow(kept);
    }
    await owner.query("update evaluations.runs set state = 'failed', error_code = 'refused', finished_at = now() where id = $1", [runId]);
    const { rows } = await owner.query('select state, dispatch_token, dispatched_at, prompt_version, input_sha256 from evaluations.runs where id = $1', [runId]);
    expect(rows).toEqual([{ ...dispatch, state: 'failed' }]);
  });

  it('fails as invalid_output, not as an unknown outcome, when the answer has text that cannot be stored', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    fake.next({}, { content: answer('es', { classification: [{ statement: 'Desviaci\u0000f3n apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) });
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'failed' });
    expect(await runRow(requested.runId)).toMatchObject({ state: 'failed', error_code: 'invalid_output' });
    const calls = await generations(w.org);
    expect(calls.map((c) => [c.status, c.error_code])).toEqual([['failed', 'schema_mismatch']]);
    // The discarded answer was charged, and the trail says so (EVL-D8).
    const cost = Number(calls[0]?.cost_micro_usd);
    expect(cost).toBeGreaterThan(0);
    expect((await evaluationEvents(w.org)).at(-1)).toMatchObject({ action: 'evaluations.evaluation.failed', new_values: { ai_calls: 1, cost_micro_usd: cost, reserved_micro_usd: 0 } });
  });
});

describe('what a snapshot and a run hold', () => {
  /** A completed evaluation of a world of its own. */
  async function completed() {
    const w = await world();
    const { fake, evaluations } = setup();
    fake.next({}, { content: answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) });
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    await settle(evaluations, w.org, requested.evaluationId);
    const ids = (
      await owner.query<{ snapshot_id: string; finding_id: string; passage_id: string }>(
        `select s.id as snapshot_id, f.id as finding_id, (select p.id from evaluations.passages p where p.snapshot_id = s.id and p.handle = 'P004') as passage_id
         from evaluations.snapshots s join evaluations.findings f on f.run_id = $2 where s.evaluation_id = $1 limit 1`,
        [requested.evaluationId, requested.runId],
      )
    ).rows[0] as { snapshot_id: string; finding_id: string; passage_id: string };
    return { w, requested, ...ids };
  }

  it('takes passages only in the transaction that froze the snapshot, findings and citations only in the one that completed the run, also from the tables’ owner', async () => {
    const { w, requested, snapshot_id, finding_id, passage_id } = await completed();
    const passage = { id: randomUUID(), organization_id: w.org, snapshot_id, handle: 'P998', kind: 'corpus', ordinal: 0, section_path: [], content: 'Añadido después', content_sha256: sha256Hex('x'), sent: 'Añadido después', sent_sha256: sha256Hex('x'), corpus: '{}', provenance: '[]', tokens: 1 };
    const finding = { id: randomUUID(), organization_id: w.org, run_id: requested.runId, ordinal: 99, origin: 'model', section: 'capa', kind: 'gap', severity: 'high', statement: 'Añadido después', support: 'supported', downgraded: false, ai_generated: true };
    const citation = { id: randomUUID(), organization_id: w.org, finding_id, ordinal: 9, passage_handle: 'P004', passage_id, quote: DESCRIPTION_QUOTE, verified: true };
    await expect(withTenant(db, w.org, null, (trx) => trx.insertInto('passages').values(passage).execute())).rejects.toThrow(/only when it is frozen/);
    await expect(withTenant(db, w.org, null, (trx) => trx.insertInto('findings').values(finding).execute())).rejects.toThrow(/only when it is completed/);
    await expect(withTenant(db, w.org, null, (trx) => trx.insertInto('citations').values(citation).execute())).rejects.toThrow(/only when its run is completed/);
    const insert = (table: string, row: Record<string, unknown>) => {
      const columns = Object.keys(row);
      return owner.query(`insert into evaluations.${table} (${columns.join(', ')}) values (${columns.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
    };
    await expect(insert('passages', passage)).rejects.toThrow(/only when it is frozen/);
    await expect(insert('findings', finding)).rejects.toThrow(/only when it is completed/);
    await expect(insert('citations', citation)).rejects.toThrow(/only when its run is completed/);
  });

  it('has a snapshot_sha256 that its rows give back, and that a changed passage would not', async () => {
    const { requested } = await completed();
    const evaluation = (await owner.query<Record<string, unknown>>('select * from evaluations.evaluations where id = $1', [requested.evaluationId])).rows[0] as Record<string, unknown>;
    const snapshot = (await owner.query<Record<string, unknown>>('select * from evaluations.snapshots where evaluation_id = $1', [requested.evaluationId])).rows[0] as Record<string, unknown>;
    const rows = (await owner.query<Record<string, unknown>>('select * from evaluations.passages where snapshot_id = $1 order by handle', [snapshot.id])).rows;
    // The hash as EVL-D8 defines it, rebuilt from what is stored.
    const passageSha = (p: Record<string, unknown>) =>
      sha256Hex(
        canonicalJson({
          handle: p.handle,
          kind: p.kind,
          path: p.path,
          role: p.role,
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
          corpus: p.corpus,
          tokens: p.tokens,
          provenance: (p.provenance as Record<string, unknown>[]).map((x) => ('score' in x ? { ...x, score: String(x.score) } : x)),
        }),
      );
    const rebuilt = (passages: Record<string, unknown>[]) =>
      sha256Hex(
        canonicalJson({
          evaluationId: evaluation.id,
          revision: { caseId: evaluation.case_id, revisionId: evaluation.revision_id, contentSha256: evaluation.revision_sha256 },
          ruleset: { runId: evaluation.rule_run_id, version: evaluation.ruleset_version, sha256: evaluation.ruleset_sha256 },
          failedRules: snapshot.failed_rules,
          corpusRelease: { id: snapshot.corpus_release_id, number: snapshot.corpus_release_number, manifestSha256: snapshot.corpus_manifest_sha256, embeddingProfile: snapshot.corpus_embedding_profile },
          libraryEmbeddingProfile: snapshot.library_embedding_profile,
          retrieval: { version: snapshot.retrieval_version, params: snapshot.retrieval_params },
          sources: snapshot.sources,
          queries: snapshot.queries,
          embeddingCallIds: snapshot.embedding_call_ids,
          pseudonymization: snapshot.pseudonymization,
          language: snapshot.language,
          factsSha256: sha256Hex(snapshot.facts_sent as string),
          rulesSha256: sha256Hex(snapshot.rules_sent as string),
          contextTruncated: snapshot.context_truncated,
          partialDocuments: snapshot.partial_documents,
          omittedDocuments: snapshot.omitted_documents,
          inputSha256: snapshot.input_sha256,
          tokens: snapshot.tokens,
          requestBytes: snapshot.request_bytes,
          frozenAt: (snapshot.frozen_at as Date).toISOString(),
          passages: passages.map((p) => ({ handle: p.handle, sha256: passageSha(p) })),
        }),
      );
    expect(rebuilt(rows)).toBe(snapshot.snapshot_sha256);
    expect(rebuilt(rows.map((p) => (p.handle === 'P004' ? { ...p, content: `${p.content as string}.` } : p)))).not.toBe(snapshot.snapshot_sha256);
  });
});
describe('the evaluations lane', () => {
  it('lets a documents.scan run while an evaluation waits for the model', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    const held = heldAnswer();
    fake.next({}, held.scripted);
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    const documents = createDocuments({ pool: app, store: createObjectStore(localStorageConfig()), clamd: localClamd(), scanAttempts: 1 });
    const uploader = { ...w.actor, role: 'qa_reviewer' };
    // As main.ts: the evaluations' lane, and the general worker without their kinds.
    const evaluationWorker = laneWorker(evaluations, w.org);
    const general = startJobWorker(app, { [SCAN_JOB]: documents.jobKinds()[SCAN_JOB] as JobKind }, { idleMs: 20, organizationId: w.org });
    try {
      // The evaluation's lane is held by the generation before the upload exists.
      await until(async () => (await evaluationRow(requested.evaluationId))?.state === 'dispatched', 'the dispatch');
      await until(() => Promise.resolve(chats(fake).length === 1), 'the generation');
      const bytes = Buffer.from(`Nota ${randomUUID()}: temperatura fuera de rango en la cámara 3.\n`);
      const upload = await documents.createUpload(uploader, w.org, { fileName: 'nota.txt', size: bytes.length }, ctx);
      if (typeof upload === 'string') throw new Error(upload);
      expect(await documents.receiveUpload(uploader, w.org, upload.versionId, new Response(bytes).body, ctx)).toBe('done');
      await until(async () => (await streamEvents(w.org)).some((e) => e.action === 'documents.version.scanned' && e.object_id === upload.versionId), 'the scan');
      const scanned = (await streamEvents(w.org)).find((e) => e.action === 'documents.version.scanned' && e.object_id === upload.versionId);
      expect(scanned).toMatchObject({ old_values: { state: 'scanning' }, new_values: { state: 'clean' } });
      expect((await evaluationRow(requested.evaluationId))?.state).toBe('dispatched');
      held.release(answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }));
      await until(async () => (await evaluationRow(requested.evaluationId))?.state === 'completed', 'the completion');
    } finally {
      await Promise.all([evaluationWorker.stop(), general.stop()]);
    }
  });
});

describe('the passages of a snapshot for E5 (EVL-D11)', () => {
  /** A completed evaluation whose report quotes a term between ASCII quotes. */
  async function completed() {
    const w = await world({ report: { text: `${REPORT}\n\nEl operario anotó "Lote ilegible" en el registro de la línea 2.`, vector: AXIS } });
    const { fake, evaluations } = setup();
    fake.next({}, { content: answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) });
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    expect(await settle(evaluations, w.org, requested.evaluationId)).toMatchObject({ state: 'completed' });
    return { w, evaluationId: requested.evaluationId };
  }
  const read = <T>(w: World, fn: (trx: Transaction<EvaluationsDB>) => Promise<T>) => withTenant(db, w.org, w.reviewer, fn);

  it('pages them in handle order with their anchor, id, evaluation and hash, filters by kind and by text as verification compares it, and gives a corpus text’s attribution', async () => {
    const { w, evaluationId } = await completed();
    const stored = await owner.query<{ id: string; handle: string; content: string; content_sha256: string; kind: string }>(
      'select p.id, p.handle, p.content, p.content_sha256, p.kind from evaluations.passages p join evaluations.snapshots s on s.id = p.snapshot_id where s.evaluation_id = $1 order by p.handle',
      [evaluationId],
    );
    expect(stored.rows.length).toBeGreaterThan(4);
    const all = await read(w, (trx) => snapshotPassages(trx, w.org, evaluationId));
    expect(all?.nextCursor).toBeNull();
    expect(all?.items.map((p) => [p.id, p.handle, p.kind, p.content, p.contentSha256, p.evaluationId])).toEqual(stored.rows.map((r) => [r.id, r.handle, r.kind, r.content, r.content_sha256, evaluationId]));
    expect(all?.items.find((p) => p.handle === 'P004')).toMatchObject({ kind: 'case_field', path: 'event.description', corpus: null });
    expect(all?.items.find((p) => p.kind === 'case_document')).toMatchObject({ role: 'deviation_report', sourceId: w.report.versionId, document: { versionId: w.report.versionId, current: true } });

    // Two at a time, each page after the last handle of the one before.
    const pages = [];
    let cursor: string | undefined;
    do {
      const page = await read(w, (trx) => snapshotPassages(trx, w.org, evaluationId, { limit: 2, cursor }));
      pages.push(page?.items.map((p) => p.handle) ?? []);
      cursor = page?.nextCursor ?? undefined;
    } while (cursor);
    expect(pages.every((p) => p.length <= 2)).toBe(true);
    expect(pages.flat()).toEqual(stored.rows.map((r) => r.handle));

    // Case and typographic quotes do not matter: «“LOTE ILEGIBLE”» finds the report's "Lote ilegible".
    const found = await read(w, (trx) => snapshotPassages(trx, w.org, evaluationId, { query: '  “LOTE   ILEGIBLE”' }));
    expect(found?.items.map((p) => p.kind)).toEqual(['case_document']);
    expect(found?.items[0]?.content).toContain('"Lote ilegible"');
    expect((await read(w, (trx) => snapshotPassages(trx, w.org, evaluationId, { query: 'ninguna frase así' })))?.items).toEqual([]);

    const corpus = await read(w, (trx) => snapshotPassages(trx, w.org, evaluationId, { kinds: ['corpus'] }));
    expect(corpus?.items.map((p) => [p.content, p.corpus])).toEqual([
      [CORPUS_TEXT, { sourceCode: 'test-ch1', sourceTitle: 'Synthetic GMP guide', edition: 'Test edition', language: 'en', state: 'current', licence: 'cc-by-4.0', attribution: '© Synthetic for tests' }],
    ]);

    // By id, the same views, for the passages a manual citation names.
    const picked = [all?.items[3], all?.items[0]].map((p) => p?.id as string);
    expect(await read(w, (trx) => passagesByIds(trx, w.org, evaluationId, [...picked, randomUUID(), 'no-es-un-id']))).toEqual([all?.items[0], all?.items[3]]);
    await expect(read(w, (trx) => snapshotPassages(trx, w.org, evaluationId, { limit: PASSAGE_PAGE_MAX + 1 }))).rejects.toThrow(RangeError);
  });

  it('gives nothing of another organization or of an evaluation without a snapshot', async () => {
    const { w, evaluationId } = await completed();
    const ids = (await read(w, (trx) => snapshotPassages(trx, w.org, evaluationId)))?.items.map((p) => p.id) ?? [];
    const other = await world();
    expect(await read(other, (trx) => snapshotPassages(trx, w.org, evaluationId))).toBeUndefined();
    expect(await read(other, (trx) => snapshotPassages(trx, other.org, evaluationId))).toBeUndefined();
    expect(await read(other, (trx) => passagesByIds(trx, other.org, evaluationId, ids))).toEqual([]);
    expect(await read(other, (trx) => passagesByIds(trx, w.org, evaluationId, ids))).toEqual([]);
    // Queued, not frozen yet: no snapshot.
    const { evaluations } = setup({ parked: true });
    const queued = await evaluations.request(other.request());
    if (typeof queued === 'string') throw new Error(queued);
    expect(await read(other, (trx) => snapshotPassages(trx, other.org, queued.evaluationId))).toBeUndefined();
  });

  it('by id, gives only the passages of the evaluation asked for, never those of another snapshot of the same organization', async () => {
    const { w, evaluationId: first } = await completed();
    const { fake, evaluations } = setup();
    fake.next({}, { content: answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }) });
    const again = await evaluations.request(w.request({ reason: 'Nueva versión del corpus' }));
    if (typeof again === 'string') throw new Error(again);
    expect(await settle(evaluations, w.org, again.evaluationId)).toMatchObject({ state: 'completed' });
    const ofFirst = (await read(w, (trx) => snapshotPassages(trx, w.org, first)))?.items ?? [];
    const ofSecond = (await read(w, (trx) => snapshotPassages(trx, w.org, again.evaluationId)))?.items ?? [];
    // Two snapshots of one tenant, each with passages of its own.
    expect(ofSecond.length).toBeGreaterThan(2);
    expect(ofSecond.some((p) => ofFirst.some((q) => q.id === p.id))).toBe(false);
    const mixed = [ofFirst[0]?.id, ofSecond[1]?.id, ofFirst[2]?.id] as string[];
    expect(await read(w, (trx) => passagesByIds(trx, w.org, again.evaluationId, mixed))).toEqual([ofSecond[1]]);
    expect(await read(w, (trx) => passagesByIds(trx, w.org, first, mixed))).toEqual([ofFirst[0], ofFirst[2]]);
    expect(await read(w, (trx) => passagesByIds(trx, w.org, 'no-es-un-id', mixed))).toEqual([]);
  });
});

describe('requested_at (REV-D4)', () => {
  it('is the database clock after the case’s lock, not the start of the request’s transaction', async () => {
    const w = await world();
    const { evaluations } = setup({ parked: true });
    const held = await holdCase(w.caseId);
    let request: ReturnType<typeof evaluations.request> | undefined;
    let released: Date | undefined;
    try {
      request = evaluations.request(w.request());
      await blockedBy(held.pid, 1);
      await sleep(300);
      released = (await owner.query<{ at: Date }>('select clock_timestamp() as at')).rows[0]?.at;
    } finally {
      await held.end();
    }
    const requested = await request;
    if (requested === undefined || typeof requested === 'string') throw new Error(String(requested));
    const { rows } = await owner.query<{ requested_at: Date }>('select requested_at from evaluations.evaluations where id = $1', [requested.evaluationId]);
    // Truncated to milliseconds, never before the lock was released.
    expect(rows[0]?.requested_at.getTime()).toBeGreaterThanOrEqual(Math.floor((released as Date).getTime()));
  });
});