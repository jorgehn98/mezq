import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { CaseContentV1, RuleId } from '@mezq/contracts/cases';
import type { OutputSection } from '@mezq/contracts/evaluations';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DB as EvaluationsDB } from '../../kernel/db/types/evaluations.ts';
import { schemaDb } from '../../kernel/db.ts';
import type { ClaimedJob } from '../../kernel/jobs/queue.ts';
import { startJobWorker, type JobHandler, type JobKind } from '../../kernel/jobs/worker.ts';
import { createObjectStore } from '../../kernel/storage.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { localClamd } from '../../kernel/testing/clamd.ts';
import { claimJob, reconcileJobFailures } from '../../kernel/testing/jobs.ts';
import { urls } from '../../kernel/testing/db.ts';
import { localStorageConfig } from '../../kernel/testing/local-db.ts';
import { setPseudonymTerms } from '../ai/index.ts';
import { budget, callsOf, fakeAi, platformBudget } from '../ai/testing/db.ts';
import { streamEvents } from '../audit/testing.ts';
import { createCases } from '../cases/index.ts';
import { SYNTHETIC_CASES } from '../cases/rules/fixtures.ts';
import type { ActiveRelease, CorpusHit } from '../corpus/index.ts';
import { createDocuments, SCAN_JOB } from '../documents/index.ts';
import { addVersion } from '../documents/testing.ts';
import { addAccount } from '../identity/testing.ts';
import { extractTxt } from '../knowledge/extract/txt.ts';
import { chunksOf, DIMENSIONS, ingest, storeEmbeddings } from '../knowledge/index.ts';
import { addMember, addOrganization } from '../organizations/testing.ts';
import { createEvaluations, evaluationForReview, evaluationManifest, listEvaluations, RECONCILE_JOB, RUN_JOB, verifyQuote, type CorpusReader, type Evaluations } from './index.ts';

// The evaluations core on the local stack as mezq_app (stage E4, SC-11, SC-12; EVL-D1, EVL-D8):
// requests and their idempotency, the snapshot frozen with its passages copied, the dispatch fence
// with its token, the one generation call on the fake OpenRouter, citations, findings, the case's
// mark, audit events without content, reruns and the reconciliation of ai.calls, the lanes of the
// workers, isolation and immutability. Each test makes its own organization. The jobs of
// evaluations run only in this file's workers, and each test's worker runs only its organization's
// (a job of another organization, left by an earlier run, is done without being run). The corpus is
// one active release for the whole platform, activated by corpus.db.test.ts in parallel, so each
// test passes its own reader (EVL-D8); corpus search itself is tested there.

vi.setConfig({ testTimeout: 90_000 });

const app = new pg.Pool({ connectionString: urls.app, max: 8 });
const owner = new pg.Pool({ connectionString: urls.admin, max: 4 });
afterAll(() => Promise.all([app.end(), owner.end()]));
beforeAll(() => platformBudget(owner));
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

/** Stores a version's text in knowledge, as extraction would, with a vector for each chunk so every search finds them. */
async function indexText(organizationId: string, versionId: string, text: string): Promise<void> {
  await withTenant(db, organizationId, null, async (trx) => {
    const source = { kind: 'document_version', id: versionId };
    await ingest(trx, { scope: { organizationId }, source, title: 'texto.txt', extraction: extractTxt(Buffer.from(text, 'utf8'), 'document') });
    const chunks = await chunksOf(trx, { organizationId }, source);
    const values = Array.from({ length: DIMENSIONS }, (_, i) => (i === 0 ? 1 : 0));
    await storeEmbeddings(trx, { scope: { organizationId }, profile: PROFILE, vectors: chunks.map((c) => ({ chunkId: c.chunkId, values })) });
  });
}

/** An organization with a reviewer and an administrator, 10 USD of budget, a deviation report and a current SOP, and a case submitted with them. */
async function world(options: { content?: CaseContentV1; extraDocuments?: { role: 'evidence'; evidenceKind: 'other'; versionId: string }[]; prepare?: (org: string) => Promise<{ role: 'evidence'; evidenceKind: 'other'; versionId: string }[]> } = {}) {
  const org = await addOrganization();
  const reviewer = randomUUID();
  const admin = randomUUID();
  await addAccount(reviewer);
  await addMember(org, reviewer, ['qa_reviewer']);
  await addAccount(admin);
  await addMember(org, admin, ['org_admin']);
  await budget(owner, org, 10_000_000);
  const report = await addVersion(org, { state: 'indexed', name: 'informe.txt' });
  await indexText(org, report.versionId, REPORT);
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

/** The core on a fake OpenRouter whose embeddings verify their route. */
function setup(options: { reader?: CorpusReader; timeoutMs?: number } = {}) {
  const { fake, ai } = fakeAi(app, options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}, { embeddingRecords: true });
  const evaluations = createEvaluations({ pool: app, ai, corpus: options.reader ?? corpusReader().reader });
  return { fake, ai, evaluations };
}

/** The core's kinds for one organization only. */
function lane(evaluations: Evaluations, organizationId: string): Record<string, JobHandler | JobKind> {
  const kinds = evaluations.jobKinds();
  const mine = (job: { organizationId: string | null }) => job.organizationId === organizationId;
  return {
    [RUN_JOB]: { run: (job, signal) => (mine(job) ? kinds[RUN_JOB].run(job, signal) : Promise.resolve()), onFailure: (job) => (mine(job) ? kinds[RUN_JOB].onFailure(job) : Promise.resolve()) },
    [RECONCILE_JOB]: (job, signal) => (mine(job) ? kinds[RECONCILE_JOB](job, signal) : Promise.resolve()),
  };
}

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
  const worker = startJobWorker(app, lane(evaluations, organizationId), { idleMs: 20 });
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

/** Claims the run job of this organization (jobs of others, left by earlier runs, are skipped and left to expire). */
async function claimFor(organizationId: string, leaseMs: number): Promise<ClaimedJob> {
  for (let tries = 0; tries < 50; tries++) {
    const job = await claimJob(app, RUN_JOB, leaseMs);
    if (job?.organizationId === organizationId) return job;
    if (!job) await sleep(20);
  }
  throw new Error('no run job of this organization');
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
  const { rows } = await owner.query<{ id: string; handle: string; kind: string; content: string; sent: string; source_id: string | null; provenance: { source: string }[] }>(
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

    const worker = startJobWorker(app, lane(evaluations, w.org), { idleMs: 20 });
    try {
      await until(async () => (await evaluationRow(requested.evaluationId))?.state === 'dispatched', 'the dispatch');
      // The answer cites what was frozen: the description, the linked report and the corpus.
      const passages = await passagesOf(requested.evaluationId);
      const report = passages.find((p) => p.kind === 'case_document') as (typeof passages)[number];
      const corpus = passages.find((p) => p.kind === 'corpus') as (typeof passages)[number];
      expect(passages.find((p) => p.handle === 'P004')?.content).toContain(DESCRIPTION_QUOTE);
      expect(report.source_id).toBe(w.report.versionId);
      expect(report.provenance).toEqual([{ source: 'full_document' }]);
      expect(passages.some((p) => p.kind === 'sop' && p.source_id === w.sop.versionId)).toBe(true);
      // Only current corpus items were asked for, and only they entered.
      expect(asked.every((s) => JSON.stringify(s) === '["current"]')).toBe(true);
      expect(passages.filter((p) => p.kind === 'corpus').map((p) => p.content)).toEqual([CORPUS_TEXT]);
      held.release(
        answer(
          'es',
          {
            classification: [{ statement: 'La clasificación menor se apoya en que las cajas no salieron.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }],
            rootCause: [{ statement: 'El informe atribuye la causa a la limpieza del cabezal.', citations: [{ ref: report.handle, quote: 'no se limpió el cabezal de impresión' }], ruleRef: 'human_root_cause' }],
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
    const { rows: jobs } = await owner.query('select count(*)::int as n from evaluations.runs where evaluation_id = $1', [a.evaluationId]);
    expect(jobs[0]).toEqual({ n: 1 });
    await settle(evaluations, w.org, a.evaluationId);
    // Asked again afterwards: the same evaluation, finished, and nothing new.
    expect(await evaluations.request(w.request({ key }))).toEqual({ evaluationId: a.evaluationId, runId: a.runId, state: 'completed', created: false });
    expect(await generations(w.org)).toHaveLength(1);
    expect(chats(fake)).toHaveLength(1);
    const other = await world();
    expect(await evaluations.request({ ...w.request({ key }), caseId: other.caseId })).toBe('key_reused');
    expect((await owner.query('select count(*)::int as n from evaluations.evaluations where organization_id = $1', [w.org])).rows[0]).toEqual({ n: 1 });
  });

  it('ends outcome_unknown when its job is claimed again while dispatched: no second call, the late result is dropped, reconcile settles ai.calls (SC-12)', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    const kinds = evaluations.jobKinds();
    const held = heldAnswer();
    fake.next({}, held.scripted);
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);

    // The first claim's handler sends the call and waits on it past its lease, as a worker cut off would.
    const first = await claimFor(w.org, 300);
    const late = kinds[RUN_JOB].run(first, new AbortController().signal);
    await until(async () => (await runRow(requested.runId))?.state === 'dispatched', 'the dispatch');
    await sleep(350);
    const second = await claimFor(w.org, 60_000);
    expect(second).toMatchObject({ id: first.id, attempt: 2 });
    await kinds[RUN_JOB].run(second, new AbortController().signal);
    expect(await runRow(requested.runId)).toMatchObject({ state: 'outcome_unknown', error_code: 'outcome_unknown' });
    expect(await caseState(w)).toEqual({ state: 'ready_for_evaluation', evaluationInProgress: false });
    expect(chats(fake)).toHaveLength(1);

    // The reconciliation is queued for five minutes after the dispatch: not due yet.
    for (let job = await claimJob(app, RECONCILE_JOB, 1); job; job = await claimJob(app, RECONCILE_JOB, 1)) expect(job.subjectId).not.toBe(requested.runId);
    await kinds[RECONCILE_JOB]({ id: randomUUID(), kind: RECONCILE_JOB, organizationId: w.org, subjectId: requested.runId, attempt: 1, maxAttempts: 1, token: '' }, new AbortController().signal);
    expect((await generations(w.org)).map((c) => [c.status, c.error_code])).toEqual([['outcome_unknown', 'abandoned']]);

    // The provider answers at last: the first handler's result finds the run no longer dispatched.
    held.release(answer('es', { classification: [{ statement: 'Tarde.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }));
    await late;
    expect(await runRow(requested.runId)).toMatchObject({ state: 'outcome_unknown' });
    expect((await owner.query('select count(*)::int as n from evaluations.findings where run_id = $1', [requested.runId])).rows[0]).toEqual({ n: 0 });
    expect((await generations(w.org)).map((c) => c.status)).toEqual(['outcome_unknown']);
    expect(chats(fake)).toHaveLength(1);
    expect((await evaluationEvents(w.org)).map((e) => e.action)).toEqual(['evaluations.evaluation.requested', 'evaluations.evaluation.outcome_unknown']);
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
    await claimJob(app, RUN_JOB, 1);
    await reconcileJobFailures(app, RUN_JOB, (lane(evaluations, w.org)[RUN_JOB] as JobKind).onFailure);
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

  it('marks context_truncated when a linked document is larger than the budget, with its passages found by search', async () => {
    const paragraph = 'Registro de lote con la desviación de etiquetado, el cabezal de impresión y la limpieza del cambio de formato en la línea 2. ';
    let large = '';
    const w = await world({
      prepare: async (org) => {
        const version = await addVersion(org, { state: 'indexed', name: 'registro.txt' });
        await indexText(org, version.versionId, Array.from({ length: 1400 }, (_, i) => `${i + 1}. ${paragraph.repeat(3)}`).join('\n\n'));
        large = version.versionId;
        return [{ role: 'evidence', evidenceKind: 'other', versionId: version.versionId }];
      },
    });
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
    const fromLarge = (await passagesOf(requested.evaluationId)).filter((p) => p.source_id === large);
    expect(fromLarge.length).toBeGreaterThan(0);
    expect(fromLarge.every((p) => p.provenance.every((x) => x.source === 'search'))).toBe(true);
    // The report still went whole, and the request stayed under its ceiling.
    expect((await passagesOf(requested.evaluationId)).find((p) => p.source_id === w.report.versionId)?.provenance).toEqual([{ source: 'full_document' }]);
    expect(Buffer.byteLength(chats(fake)[0]?.text ?? '', 'utf8')).toBeLessThanOrEqual(720_000);
    const listed = await evaluations.listEvaluations(w.org, w.reviewer, w.caseId);
    expect(listed[0]).toMatchObject({ contextTruncated: true, partialDocumentVersionIds: [large] });
  });

  it('sends no pseudonymized term to the model and restores them in what it stores; the snapshot keeps only their count and hash', async () => {
    const w = await world();
    const terms = ['Producto ficticio PF-210', 'Acondicionamiento'];
    await withTenant(db, w.org, w.admin, (trx) => setPseudonymTerms(trx, { organizationId: w.org, terms, actor: { userId: w.admin, name: 'Ada', email: 'ada@example.test', role: 'org_admin' }, reason: 'Nombres internos' }));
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
    expect(rest).toEqual({ enabled: true, termCount: 2, schemeVersion: 'pseudonym-1' });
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
    expect((await runRow(second.runId))?.input_sha256).toBe((await runRow(requested.runId))?.input_sha256);
    expect(await rerun('Otra vez')).toBe('not_rerunnable');
    expect((await evaluationEvents(w.org)).map((e) => [e.action, e.reason])).toEqual([
      ['evaluations.evaluation.requested', null],
      ['evaluations.evaluation.outcome_unknown', null],
      ['evaluations.evaluation.rerun_requested', 'El proveedor no respondió'],
      ['evaluations.evaluation.completed', null],
    ]);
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

describe('the evaluations lane', () => {
  it('lets a documents.scan run while an evaluation waits for the model', async () => {
    const w = await world();
    const { fake, evaluations } = setup();
    const held = heldAnswer();
    fake.next({}, held.scripted);
    const requested = await evaluations.request(w.request());
    if (typeof requested === 'string') throw new Error(requested);
    const documents = createDocuments({ pool: app, store: createObjectStore(localStorageConfig()), clamd: localClamd(), scanAttempts: 1 });
    const bytes = Buffer.from(`Nota ${randomUUID()}: temperatura fuera de rango en la cámara 3.\n`);
    const uploader = { ...w.actor, role: 'qa_reviewer' };
    const upload = await documents.createUpload(uploader, w.org, { fileName: 'nota.txt', size: bytes.length });
    if (typeof upload === 'string') throw new Error(upload);
    expect(await documents.receiveUpload(uploader, w.org, upload.versionId, new Response(bytes).body, ctx)).toBe('done');

    // As main.ts: the general worker without the evaluations' kinds, and the evaluations' lane.
    const evaluationWorker = startJobWorker(app, lane(evaluations, w.org), { idleMs: 20 });
    const general = startJobWorker(app, { [SCAN_JOB]: documents.jobKinds()[SCAN_JOB] as JobKind }, { idleMs: 20 });
    try {
      await until(async () => (await evaluationRow(requested.evaluationId))?.state === 'dispatched', 'the dispatch');
      await until(async () => {
        const version = (await documents.documentDetail(w.org, w.reviewer, upload.documentId))?.versions.find((v) => v.id === upload.versionId);
        return version !== undefined && version.state !== 'scanning';
      }, 'the scan');
      expect((await evaluationRow(requested.evaluationId))?.state).toBe('dispatched');
      held.release(answer('es', { classification: [{ statement: 'Apoyada.', citations: [{ ref: 'P004', quote: DESCRIPTION_QUOTE }] }] }));
      await until(async () => (await evaluationRow(requested.evaluationId))?.state === 'completed', 'the completion');
    } finally {
      await Promise.all([evaluationWorker.stop(), general.stop()]);
    }
  });
});