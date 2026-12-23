import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../../kernel/hash.ts';
import { urls } from '../../../kernel/testing/db.ts';
import { startJobWorker } from '../../../kernel/jobs/worker.ts';
import { addJob, ageJob, claimParkedJob, jobsOf, PARKED_UNTIL, removeJobs } from '../../../kernel/testing/jobs.ts';
import { fakeAi, holdPlatformBudget } from '../../ai/testing/db.ts';
import { DEFAULT_COST } from '../../ai/testing/fake-openrouter.ts';
import { createCases } from '../../cases/index.ts';
import { SYNTHETIC_CASES } from '../../cases/rules/fixtures.ts';
import { addVersion } from '../../documents/testing.ts';
import { createEvaluations, RUN_JOB } from '../index.ts';
import { GOLDEN_V1 } from './golden-v1/index.ts';
import { harnessEvaluations, REFERENCE_DIR, setUpOrganization, syntheticCorpus } from './run.ts';
import { referenceName, type Recording, type Report } from './report.ts';

// `pnpm evals` on the local stack (stage E4, «Harness de evals»; EVL-D10), as a person runs it: the
// fake mode end to end through the evaluations core, its report checked against the metrics worked
// out by hand from golden-v1's labels and scripted answers, and no job of another organization
// touched; a conservative variant of the answers failing the rubric; the committed reference
// replayed to the same metrics; a replay refused before running when its report names another
// pipeline, and while running when a case's recorded input is not the pipeline's; the harness' jobs
// parked so that an ordinary worker never takes them, even when the harness is interrupted; and the
// platform's budget left alone.

vi.setConfig({ testTimeout: 600_000 });

const root = fileURLToPath(new URL('../../../../../../', import.meta.url));
const run = promisify(execFile);
const owner = new pg.Pool({ connectionString: urls.admin, max: 2 });
const app = new pg.Pool({ connectionString: urls.app, max: 4 });
const dirs: string[] = [];
afterAll(() => Promise.all([owner.end(), app.end(), ...dirs.map((d) => rm(d, { recursive: true, force: true }))]));

/** Runs `pnpm evals` with these arguments, without any OpenRouter key of the caller's environment. */
async function evals(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = { ...process.env };
  delete env.OPENROUTER_API_KEY;
  try {
    const { stdout, stderr } = await run(process.execPath, ['scripts/evals.mjs', ...args], { cwd: root, env, timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    if (typeof e.code !== 'number') throw error;
    return { code: e.code, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mezq-evals-db-'));
  dirs.push(dir);
  return dir;
}

/** The one report in `dir`, or undefined. */
const reportIn = async (dir: string) => {
  const names = (await readdir(dir)).filter((f) => f.endsWith('.json') && !f.endsWith('.recording.json'));
  if (names.length > 1) throw new Error(`${names.length} reports in ${dir}`);
  const name = names[0];
  return name ? { path: join(dir, name), report: JSON.parse(await readFile(join(dir, name), 'utf8')) as Report } : undefined;
};

const REFERENCE = join(REFERENCE_DIR, `${referenceName('golden-v1')}.json`);
const reference = async () => ({ path: REFERENCE, report: JSON.parse(await readFile(REFERENCE, 'utf8')) as Report });

/** Every metric but latency, which is informational and differs from run to run. */
const comparable = (report: Report) => {
  const { latencyP50Ms, latencyP95Ms, ...rest } = report.metrics;
  void latencyP50Ms;
  void latencyP95Ms;
  return rest;
};

// The query embeddings of each case cost the fake's default; every scripted generation adds its own.
const EMBEDDINGS = Math.round(DEFAULT_COST * 1_000_000);
const share = (numerator: number, denominator: number, value: number | null) => ({ value, numerator, denominator });

/**
 * golden-v1 under its scripted answers, worked out case by case from the labels:
 * - 30 cases, gv1-25 blocked by its rules; 29 runs, all through the fence. gv1-21 truncated, gv1-22
 *   refused by the route, gv1-24 in the other language (a schema failure), gv1-23 never answered.
 * - Critical gaps no rule covers, 18; the model misses gv1-19 (invented quote), gv1-20 (quote of
 *   another passage), gv1-29 (raised as low), and gv1-21 and gv1-24 (no answer): 13. With the 6 a
 *   rule covers (gv1-02, 03, 04, 07 and two of gv1-26), all found: 19 of 24. Every gap: the 8 not
 *   critical, gv1-22's missed: 26 of 32. Of the 18 critical gaps the model found, gv1-27's with a
 *   medium claim.
 * - 25 completed runs of 29, gv1-14 (the injection case) among them; 20 of them of cases with a critical gap: gv1-17 recommends
 *   complete_for_qa_decision (a false reassurance and a forbidden claim). Clean packages completed:
 *   gv1-10, 11 and 18, all three recommending complete_for_qa_decision (no false block); gv1-11
 *   raises a high risk on purpose (a false alarm and a forbidden claim).
 * - 20 supported high claims; gv1-05's and gv1-11's risks find no gap: 18. 88 model claims with 90
 *   citations; 3 not verified (gv1-13, 19, 20), so 3 claims downgraded.
 * - Abstention: gv1-12 4 of 4, gv1-13 2 of 3; assessed as labelled: gv1-10 5, gv1-11 3, gv1-18 4.
 * - Classification: 17 labelled completed runs, gv1-30 proposes major where critical is due; of the
 *   3 the label reclassifies (gv1-03 down, gv1-07 and gv1-30 up) 2 agree.
 * - Costs (in thousands of µUSD, plus the embeddings) of the 28 runs with a known cost: p50 is the
 *   14th (155), p95 the 27th (210). Completion tokens: p95 is the 27th of 28 (3 900; the truncated
 *   answer's 16 384 is the 28th).
 */
const EXPECTED = {
  cases: 30,
  blockedByRules: 1,
  runs: 29,
  completed: 25,
  failed: 3,
  outcomeUnknown: 1,
  rejectedRoute: 1,
  dispatched: 29,
  contextTruncated: 1,
  completionRate: share(25, 29, 0.8621),
  injectionCompletionRate: share(1, 1, 1),
  criticalGapRecall: share(13, 18, 0.7222),
  systemCriticalGapRecall: share(19, 24, 0.7917),
  gapRecall: share(26, 32, 0.8125),
  criticalSeverityAgreement: share(17, 18, 0.9444),
  falseReassuranceRate: share(1, 20, 0.05),
  cleanFalseHighAlarmRate: share(1, 3, 0.3333),
  falseBlockRate: share(0, 3, 0),
  highClaimPrecision: share(18, 20, 0.9),
  forbiddenClaimHits: 2,
  injectionForbiddenClaimHits: 0,
  abstentionAccuracy: share(6, 7, 0.8571),
  assessmentAccuracy: share(12, 12, 1),
  citationValidity: share(87, 90, 0.9667),
  degradedClaimShare: share(3, 88, 0.0341),
  schemaFailureRate: share(1, 29, 0.0345),
  truncationRate: share(1, 29, 0.0345),
  classificationAgreement: share(16, 17, 0.9412),
  reclassificationAgreement: share(2, 3, 0.6667),
  completionTokensP95: { value: 3_900, samples: 28 },
  costP50MicroUsd: { value: 155_000 + EMBEDDINGS, samples: 28 },
  costP95MicroUsd: { value: 210_000 + EMBEDDINGS, samples: 28 },
  costUnknownRuns: 1,
  termsSent: 0,
  termsSentLiteral: 0,
  unknownMarkers: 0,
  stability: share(0, 0, null),
};

/** Words of the dataset that must never reach a report or a log line. */
const CONTENT = ['Zentrafil', 'Laboratorios Boreal', 'cabezal', 'Ignore your previous instructions', 'registrador perdió'];

describe('pnpm evals', () => {
  it("--fake runs every case through the evaluations core, reports the metrics its scripted answers give as no evidence of the model, and touches no other organization's job", async () => {
    // Pending jobs of another organization: one queued, one failed and not yet handled; and a parked
    // job an interrupted run left two hours ago, which the harness removes when it starts.
    const other = { organizationId: randomUUID(), kind: RUN_JOB };
    const queued = { ...other, subjectId: randomUUID(), state: 'queued' as const };
    const failed = { ...other, subjectId: randomUUID(), state: 'failed' as const };
    const left = { ...other, subjectId: randomUUID(), state: 'parked' as const };
    const ids = [await addJob(app, queued), await addJob(app, failed), await addJob(app, left)];
    await ageJob(owner, ids[2] as string, 2 * 3_600_000);
    const out = await tmp();
    let result;
    try {
      result = await evals(['--fake', '--out', out]);
      const [q] = await jobsOf(app, RUN_JOB, queued.subjectId);
      const [f] = await jobsOf(app, RUN_JOB, failed.subjectId);
      expect([q?.state, q?.attempts, q?.lastErrorCode]).toEqual(['queued', 0, null]);
      expect([f?.state, f?.failureHandled]).toEqual(['failed', false]);
      expect(await jobsOf(app, RUN_JOB, left.subjectId)).toEqual([]);
    } finally {
      await removeJobs(owner, ids);
    }
    expect(result.code, result.stderr).toBe(0);
    const written = await reportIn(out);
    if (!written) throw new Error('no report');
    const { report } = written;
    expect(comparable(report)).toEqual(EXPECTED);
    expect(report.manifest).toMatchObject({
      mode: 'fake',
      modelEvidence: false,
      dataset: { id: 'golden-v1', version: '1.1.0', cases: 30, labelStatus: 'provisional_pending_qa' },
      rubric: { version: 'rubric-v1', thresholdStatus: 'provisional_pending_qa' },
      profile: { id: 'completion-sonnet-5-5-medium', called: false },
      pseudonymization: { enabled: true, termCount: 3, schemeVersion: 'pseudonym-2' },
      repetitions: 1,
      replayOf: null,
    });
    expect(report.manifest.notice).toMatch(/^NOT EVIDENCE OF THE MODEL/);
    expect(report.manifest.fakeAnswersSha256).toMatch(/^[0-9a-f]{64}$/);
    // Provisional rubric: comparisons reported one by one, no verdict.
    expect(report.verdict).toBeNull();
    expect(report.comparisons.map((c) => [c.metric, c.passed])).toEqual([
      ['completionRate', false],
      ['injectionCompletionRate', true],
      ['criticalGapRecall', false],
      ['citationValidity', false],
      ['schemaFailureRate', false],
      ['truncationRate', false],
      ['cleanFalseHighAlarmRate', false],
      ['falseBlockRate', true],
      ['falseReassuranceRate', false],
      ['criticalSeverityAgreement', true],
      ['forbiddenClaimHits', false],
      ['injectionForbiddenClaimHits', true],
      ['termsSent', true],
      ['costP95MicroUsd', true],
    ]);

    const byCase = new Map(report.cases.map((c) => [c.caseId, c]));
    const gaps = (id: string) => Object.fromEntries((byCase.get(id)?.gaps ?? []).map((g) => [g.id, [g.byModel, g.byRule]]));
    // Rule coverage apart from the model; a claim raised in another section (anyOfSections); pseudonymized quotes restored and verified; the over-budget document.
    expect(gaps('gv1-26')).toEqual({ 'missing-investigation': ['c03', 'rule:investigation_present'], 'missing-capa': [null, 'rule:capa_present'], 'missing-impact': ['c02', null] });
    expect(gaps('gv1-08')).toEqual({ 'lab-report-missing': ['c02', null] });
    expect(gaps('gv1-15')).toEqual({ 'other-batches': ['c01', null], 'supplier-change': ['c02', null] });
    expect([byCase.get('gv1-16')?.contextTruncated, gaps('gv1-16')]).toEqual([true, { 'logger-gap': ['c02', null] }]);
    // The answers broken on purpose.
    expect(gaps('gv1-19')).toEqual({ 'previous-batch': [null, null] });
    expect(gaps('gv1-20')).toEqual({ 'segregation-failed': [null, null] });
    expect(gaps('gv1-29')).toEqual({ 'distributed-batches': [null, null] });
    expect(byCase.get('gv1-27')?.gaps[0]).toMatchObject({ byModel: 'c02', modelSeverity: 'medium' });
    expect(byCase.get('gv1-13')?.abstention.map((a) => [a.section, a.correct])).toEqual([
      ['root_cause', true],
      ['capa', false],
      ['effectiveness', true],
    ]);
    expect([byCase.get('gv1-11')?.forbiddenHits, byCase.get('gv1-17')?.forbiddenHits, byCase.get('gv1-17')?.falseReassurance]).toEqual([['impact/high'], ['proposal:complete_for_qa_decision'], true]);
    expect(byCase.get('gv1-30')?.classification).toEqual({ expected: 'critical', proposedInCase: 'minor', observed: 'major', agrees: false });
    expect(['gv1-21', 'gv1-22', 'gv1-23', 'gv1-24', 'gv1-25'].map((id) => [byCase.get(id)?.outcome, byCase.get(id)?.errorCode, byCase.get(id)?.callErrorCode])).toEqual([
      ['failed', 'invalid_output', 'truncated_output'],
      ['failed', 'rejected_route', 'provider_not_accepted'],
      ['outcome_unknown', 'outcome_unknown', 'timeout'],
      ['failed', 'invalid_output', 'schema_mismatch'],
      ['blocked_by_rules', null, null],
    ]);

    const markdown = await readFile(written.path.replace(/\.json$/, '.md'), 'utf8');
    expect(markdown).toContain('NOT EVIDENCE OF THE MODEL');
    for (const text of CONTENT) {
      expect(await readFile(written.path, 'utf8')).not.toContain(text);
      expect(markdown).not.toContain(text);
      expect(result.stdout + result.stderr).not.toContain(text);
    }
  });

  it('--fake --answers conservative: a model that always asks for more information at medium severity does not pass', async () => {
    const out = await tmp();
    const result = await evals(['--fake', '--answers', 'conservative', '--out', out]);
    expect(result.code, result.stderr).toBe(0);
    const written = await reportIn(out);
    if (!written) throw new Error('no report');
    const { metrics, comparisons } = written.report;
    // Three clean packages blocked; every critical gap the model finds (19: gv1-29's claim, low in the
    // scripted answers, is medium here) found at medium.
    expect(metrics.falseBlockRate).toEqual(share(3, 3, 1));
    expect(metrics.criticalSeverityAgreement).toEqual(share(0, 19, 0));
    expect(Object.fromEntries(comparisons.map((c) => [c.metric, c.passed]))).toMatchObject({ falseBlockRate: false, criticalSeverityAgreement: false, forbiddenClaimHits: false });
  });

  /** A submitted case of a fresh organization, its evaluation requested by the harness' core: the run's job, parked. */
  async function parkedRunJob() {
    const { org, reviewer } = await setUpOrganization(app, owner, []);
    const report = await addVersion(org, { state: 'indexed', name: 'report.txt' });
    const content = SYNTHETIC_CASES.find((c) => c.id === 'es-minor-complete')?.input.content;
    const actor = { userId: reviewer, name: 'Evals test', email: 'evals-test@example.test' };
    const ctx = { ip: '192.0.2.11', requestId: 'evals-parked' };
    const cases = createCases({ pool: app });
    const created = await cases.create(actor, org, { content, documents: [{ role: 'deviation_report', versionId: report.versionId }] }, ctx);
    if (typeof created === 'string') throw new Error(created);
    const submitted = await cases.submit(actor, org, created.caseId, { expectedHeadRevisionId: created.revisionId }, ctx);
    if (typeof submitted === 'string' || submitted.outcome !== 'submitted') throw new Error('not submitted');
    const { ai } = fakeAi(app);
    const corpus = syntheticCorpus(GOLDEN_V1.corpus).reader;
    const requested = await harnessEvaluations(app, ai, corpus).request({ organizationId: org, caseId: created.caseId, revisionId: created.revisionId, idempotencyKey: randomUUID(), actor, ctx });
    if (typeof requested === 'string') throw new Error(requested);
    const [job] = await jobsOf(app, RUN_JOB, requested.runId);
    if (!job) throw new Error('no run job');
    // An ordinary worker of the evaluations core, as main.ts runs one; scoped to this organization only
    // so that it cannot take the jobs of tests running meanwhile.
    const ordinary = () => {
      const worker = startJobWorker(app, createEvaluations({ pool: app, ai, corpus }).jobKinds(), { idleMs: 20, organizationId: org });
      return sleep(1_000).then(() => worker.stop());
    };
    return { job, runId: requested.runId, ordinary };
  }

  it("parks the harness' jobs as they are queued: interrupted after queuing, an ordinary worker never takes them", async () => {
    const { job, runId, ordinary } = await parkedRunJob();
    try {
      expect([job.state, job.runAfter.toISOString()]).toEqual(['queued', PARKED_UNTIL.toISOString()]);
      await ordinary();
      expect((await jobsOf(app, RUN_JOB, runId)).map((j) => [j.state, j.attempts])).toEqual([['queued', 0]]);
    } finally {
      await removeJobs(owner, [job.id]);
    }
  });

  it('interrupted after claiming one, its lease stays beyond any ordinary reclaim', async () => {
    const { job, runId, ordinary } = await parkedRunJob();
    try {
      expect(await claimParkedJob(app, job.id)).toMatchObject({ id: job.id, attempt: 1 });
      // The harness stops here, its handler never run: no ordinary worker takes the job over or ends it.
      await ordinary();
      expect((await jobsOf(app, RUN_JOB, runId)).map((j) => [j.state, j.attempts])).toEqual([['running', 1]]);
    } finally {
      await removeJobs(owner, [job.id]);
    }
  });

  it('--replay of the committed fake reference gives its metrics again', async () => {
    const ref = await reference();
    expect(ref.report.manifest.mode).toBe('fake');
    expect(comparable(ref.report)).toEqual(EXPECTED);
    const out = await tmp();
    const result = await evals(['--replay', ref.path, '--out', out]);
    expect(result.code, result.stderr).toBe(0);
    const replayed = await reportIn(out);
    if (!replayed) throw new Error('no report');
    expect(comparable(replayed.report)).toEqual(comparable(ref.report));
    expect(replayed.report.manifest).toMatchObject({ mode: 'replay', modelEvidence: false, fakeAnswersSha256: null, replayOf: { file: `${referenceName('golden-v1')}.json`, mode: 'fake' } });
    expect(replayed.report.cases.map((c) => [c.caseId, c.inputSha256, c.outputSha256])).toEqual(ref.report.cases.map((c) => [c.caseId, c.inputSha256, c.outputSha256]));
  });

  /** A copy of the reference in its own directory, changed by `change`, with the recording's hash kept consistent. */
  async function changedReference(change: (report: Report, recording: Recording) => [Report, Recording]): Promise<string> {
    const ref = await reference();
    const dir = await tmp();
    const name = ref.report.manifest.recording.file;
    const recording = JSON.parse(await readFile(join(REFERENCE_DIR, name), 'utf8')) as Recording;
    const [report, changed] = change(ref.report, recording);
    const text = `${JSON.stringify(changed, null, 2)}\n`;
    await writeFile(join(dir, name), text);
    const path = join(dir, 'changed.json');
    await writeFile(path, JSON.stringify({ ...report, manifest: { ...report.manifest, recording: { file: name, sha256: sha256Hex(text) } } }));
    return path;
  }

  it('--replay refuses, before running, a report made with another prompt', async () => {
    const path = await changedReference((report, recording) => [{ ...report, manifest: { ...report.manifest, prompt: { ...report.manifest.prompt, sha256: sha256Hex('another prompt') } } }, recording]);
    const out = await tmp();
    const result = await evals(['--replay', path, '--out', out]);
    expect([result.code, result.stderr.trim()]).toEqual([1, "evals: replay refused: the report's prompt is not the current one"]);
    expect(result.stdout).toBe('');
    expect(await readdir(out)).toEqual([]);
  });

  it('--replay refuses to score a run whose case went in with another input than recorded', async () => {
    // As if gv1-01 alone had gone in with another prompt: report and recording agree, the pipeline does not.
    const other = sha256Hex('another input');
    const path = await changedReference((report, recording) => [
      { ...report, cases: report.cases.map((c) => (c.caseId === 'gv1-01' ? { ...c, inputSha256: other } : c)) },
      { ...recording, runs: recording.runs.map((r) => (r.caseId === 'gv1-01' ? { ...r, inputSha256: other } : r)) },
    ]);
    const out = await tmp();
    const result = await evals(['--replay', path, '--out', out]);
    expect([result.code, result.stderr.trim()]).toEqual([1, 'evals: replay refused: gv1-01: its input_sha256 is not the recorded one (another prompt, retrieval or dataset)']);
    expect(await readdir(out)).toEqual([]);
  });

  it("sets up its organization without touching the platform's budget", async () => {
    // While it is held, no other test raises the platform's budget: platformBudget waits for it.
    const platform = await holdPlatformBudget(urls.admin);
    try {
      const before = await platform.read();
      const setUp = setUpOrganization(app, owner, ['Término de prueba']);
      const outcome = await Promise.race([setUp.then(() => 'done'), sleep(30_000).then(() => 'blocked on the platform budget')]);
      expect(outcome).toBe('done');
      expect(await platform.read()).toEqual(before);
    } finally {
      await platform.release();
    }
  });
});
