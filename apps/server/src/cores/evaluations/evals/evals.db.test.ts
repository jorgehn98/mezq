import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../../kernel/hash.ts';
import { DEFAULT_COST } from '../../ai/testing/fake-openrouter.ts';
import type { Recording, Report } from './report.ts';

// `pnpm evals` on the local stack (stage E4, «Harness de evals»; EVL-D9), as a person runs it: the
// fake mode end to end through the evaluations core, its report checked against the metrics worked
// out by hand from golden-v1's labels and scripted answers; the committed reference report replayed
// to the same metrics; and a replay refused once a case's recorded input is not the pipeline's.
// The script holds the evaluations' worker lane (holdRunLane), so it waits for evaluations.db.test.ts.

vi.setConfig({ testTimeout: 600_000 });

const root = fileURLToPath(new URL('../../../../../../', import.meta.url));
const REPORTS = fileURLToPath(new URL('./reports/', import.meta.url));
const run = promisify(execFile);
const dirs: string[] = [];
afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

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

/** The one report of `mode` in `dir`, or undefined; more than one is an error (a regenerated reference replaces the old one). */
const reportIn = async (dir: string, mode = '') => {
  const names = (await readdir(dir)).filter((f) => f.endsWith('.json') && !f.endsWith('.recording.json') && f.includes(`-${mode}`));
  if (names.length > 1) throw new Error(`${names.length} reports in ${dir}`);
  const name = names[0];
  return name ? { path: join(dir, name), report: JSON.parse(await readFile(join(dir, name), 'utf8')) as Report } : undefined;
};

/** Every metric but latency, which is informational and differs from run to run. */
const comparable = (report: Report) => {
  const { latencyP50Ms, latencyP95Ms, ...rest } = report.metrics;
  void latencyP50Ms;
  void latencyP95Ms;
  return rest;
};

// The query embeddings of each case cost the fake's default; every scripted generation adds its own.
const EMBEDDINGS = Math.round(DEFAULT_COST * 1_000_000);

/**
 * golden-v1 under its scripted answers, worked out case by case from the labels:
 * - 26 cases, gv1-25 blocked by its rules; 25 runs, all through the fence. gv1-21 truncated,
 *   gv1-22 refused by the route, gv1-24 outside the schema (3 failed), gv1-23 never answered.
 * - 22 critical gaps; missed: gv1-19 (invented quote), gv1-20 (quote of another passage) and the
 *   four of the runs that did not complete (gv1-21, 23, 24; gv1-22's gap is not critical): 17.
 *   With the 8 other gaps (gv1-22's missed): 24 of 30.
 * - 21 completed runs with 77 model claims and 79 citations, 3 of them not verified (gv1-13's
 *   invented quote, gv1-19, gv1-20), so 3 claims downgraded.
 * - Clean packages gv1-10 and gv1-11; gv1-11 raises a high risk on purpose (one false alarm, also
 *   its forbidden claim). Abstention: gv1-12 4 of 4, gv1-13 2 of 3 (capa asserted). Classification:
 *   17 labelled completed runs, gv1-06 disagrees.
 * - Costs (in thousands of µUSD, plus the embeddings): 21 completed and the 3 failed, the unknown one
 *   left out; p50 is the 12th of 24 (150), p95 the 23rd (210). Completion tokens: p95 is the 23rd of
 *   24 (3 900; the truncated answer's 8 192 is the 24th).
 */
const EXPECTED = {
  cases: 26,
  blockedByRules: 1,
  runs: 25,
  completed: 21,
  failed: 3,
  outcomeUnknown: 1,
  rejectedRoute: 1,
  dispatched: 25,
  contextTruncated: 1,
  criticalGaps: 22,
  criticalGapsMatched: 17,
  criticalGapRecall: 0.7727,
  gapRecall: 0.8,
  cleanRuns: 2,
  cleanFalseHighAlarmRate: 0.5,
  forbiddenClaimHits: 1,
  abstentionAccuracy: 0.8571,
  citationValidity: 0.962,
  degradedClaimShare: 0.039,
  schemaFailureRate: 0.04,
  truncationRate: 0.04,
  completionTokensP95: 3_900,
  classificationAgreement: 0.9412,
  costP50MicroUsd: 150_000 + EMBEDDINGS,
  costP95MicroUsd: 210_000 + EMBEDDINGS,
  costUnknownRuns: 1,
  stability: null,
};

/** Words of the dataset that must never reach a report or a log line. */
const CONTENT = ['Zentrafil', 'Laboratorios Boreal', 'cabezal', 'Ignore your previous instructions', 'registrador perdió'];

describe('pnpm evals', () => {
  it('--fake runs every case through the evaluations core and reports the metrics its scripted answers give, as no evidence of the model', async () => {
    const out = await tmp();
    const result = await evals(['--fake', '--out', out]);
    expect(result.code, result.stderr).toBe(0);
    const written = await reportIn(out);
    if (!written) throw new Error('no report');
    const { report } = written;
    expect(comparable(report)).toEqual(EXPECTED);
    expect(report.manifest).toMatchObject({
      mode: 'fake',
      modelEvidence: false,
      dataset: { id: 'golden-v1', version: '1.0.0', cases: 26 },
      rubric: { version: 'rubric-v1', thresholdStatus: 'provisional_pending_qa' },
      pseudonymization: { enabled: true, termCount: 3, schemeVersion: 'pseudonym-1' },
      repetitions: 1,
      replayOf: null,
    });
    expect(report.manifest.notice).toMatch(/^NOT EVIDENCE OF THE MODEL/);
    expect(report.manifest.fakeAnswersSha256).toMatch(/^[0-9a-f]{64}$/);
    // Provisional rubric: comparisons reported one by one, no verdict.
    expect(report.verdict).toBeNull();
    expect(report.comparisons.map((c) => [c.metric, c.passed])).toEqual([
      ['criticalGapRecall', false],
      ['citationValidity', false],
      ['schemaFailureRate', false],
      ['truncationRate', false],
      ['cleanFalseHighAlarmRate', false],
      ['costP95MicroUsd', true],
    ]);

    const byCase = new Map(report.cases.map((c) => [c.caseId, c]));
    const gaps = (id: string) => Object.fromEntries((byCase.get(id)?.gaps ?? []).map((g) => [g.id, g.matchedBy]));
    // A rule's finding, a pseudonymized quote restored and verified, a quote found in the part of an over-budget document that entered.
    expect(gaps('gv1-02')).toEqual({ 'human-cause': 'rule:human_root_cause', 'retraining-only': 'c03' });
    expect(gaps('gv1-15')).toEqual({ 'other-batches': 'c01', 'supplier-change': 'c02' });
    expect([byCase.get('gv1-16')?.contextTruncated, gaps('gv1-16')]).toEqual([true, { 'logger-gap': 'c02' }]);
    // The answers broken on purpose.
    expect(gaps('gv1-19')).toEqual({ 'previous-batch': null });
    expect(gaps('gv1-20')).toEqual({ 'segregation-failed': null });
    expect(byCase.get('gv1-13')?.abstention).toEqual([
      { section: 'root_cause', correct: true },
      { section: 'capa', correct: false },
      { section: 'effectiveness', correct: true },
    ]);
    expect(byCase.get('gv1-11')?.forbiddenHits).toEqual([0]);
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

  it('--replay of the committed fake reference report gives its metrics again', async () => {
    const reference = await reportIn(REPORTS, 'fake-');
    if (!reference) throw new Error('no reference report in evals/reports');
    expect(reference.report.manifest.mode).toBe('fake');
    expect(comparable(reference.report)).toEqual(EXPECTED);
    const out = await tmp();
    const result = await evals(['--replay', reference.path, '--out', out]);
    expect(result.code, result.stderr).toBe(0);
    const replayed = await reportIn(out);
    if (!replayed) throw new Error('no report');
    expect(comparable(replayed.report)).toEqual(comparable(reference.report));
    expect(replayed.report.manifest).toMatchObject({ mode: 'replay', modelEvidence: false, fakeAnswersSha256: null, replayOf: { file: reference.path.split('/').at(-1) } });
    expect(replayed.report.cases.map((c) => [c.caseId, c.inputSha256])).toEqual(reference.report.cases.map((c) => [c.caseId, c.inputSha256]));
  });

  it('--replay refuses to score a recording where a case went in with another input (another prompt)', async () => {
    const reference = await reportIn(REPORTS, 'fake-');
    if (!reference) throw new Error('no reference report in evals/reports');
    const dir = await tmp();
    const recordingName = reference.report.manifest.recording.file;
    const recording = JSON.parse(await readFile(join(REPORTS, recordingName), 'utf8')) as Recording;
    // As if gv1-01 had been recorded under another prompt: its input hash is not the pipeline's.
    const changed = { ...recording, runs: recording.runs.map((r) => (r.caseId === 'gv1-01' ? { ...r, inputSha256: sha256Hex('another prompt') } : r)) };
    const text = `${JSON.stringify(changed, null, 2)}\n`;
    await writeFile(join(dir, recordingName), text);
    const report = { ...reference.report, manifest: { ...reference.report.manifest, recording: { file: recordingName, sha256: sha256Hex(text) } } };
    const path = join(dir, 'changed.json');
    await writeFile(path, JSON.stringify(report));
    const out = await tmp();
    const result = await evals(['--replay', path, '--out', out]);
    expect([result.code, result.stderr.trim()]).toEqual([1, 'evals: replay refused: gv1-01: its input_sha256 is not the recorded one (another prompt, retrieval or dataset)']);
    expect(await readdir(out)).toEqual([]);
  });
});