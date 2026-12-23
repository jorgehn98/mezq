import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { manifestFor, readReplay, RECORDING_FORMAT, renderMarkdown, replayRefusals, ReplayError, reportName, serializeRecording, writeReport, type ManifestCore, type Recording, type Report } from './report.ts';
import { metricsOf } from './score.ts';

// The report's contract (EVL-D10): only a live run is evidence of the model and every other report
// says so first; a replay is refused before running when its report was made with another pipeline
// or its recording is not its own, and reads the recording only with the hash the report names.

const dirs: string[] = [];
afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

const core: ManifestCore = {
  dataset: { id: 'golden-v1', version: '1.0.0', sha256: 'd'.repeat(64), cases: 30, labelStatus: 'provisional_pending_qa' },
  rubric: { version: 'rubric-v1', sha256: 'r'.repeat(64), thresholdStatus: 'provisional_pending_qa' },
  prompt: { version: 'evaluation-1.0.0', sha256: 'p'.repeat(64) },
  outputSchema: { version: 'mezq.evaluation.v1', sha256: 's'.repeat(64) },
  retrieval: { version: 'retrieval-1', paramsSha256: 'q'.repeat(64) },
  profile: { id: 'completion-sonnet-5-5', hash: 'h'.repeat(64), called: false },
  corpus: { release: 'synthetic-corpus-1', sha256: 'c'.repeat(64), passages: 44 },
  pseudonymization: { enabled: true, termCount: 3, termsSha256: 't'.repeat(64), schemeVersion: 'pseudonym-1' },
};
const rest = {
  ...core,
  createdAt: '2026-12-18T10:00:00.000Z',
  commit: 'abc123',
  fakeAnswersSha256: null,
  adjudication: null,
  repetitions: 1,
  recording: { file: 'x.recording.json', sha256: '0'.repeat(64) },
  replayOf: null,
};
const metrics = metricsOf(0, [], new Map());
const reportOf = (manifest: Report['manifest'], cases: Report['cases'] = []): Report => ({ format: 'mezq.evals.report.v1', manifest, metrics, comparisons: [], verdict: null, ignoredAdjudications: 0, cases });

describe('a report', () => {
  it.each(['fake', 'replay'] as const)('of a %s run is never evidence of the model, says so first and names the profile as not called', (mode) => {
    const manifest = manifestFor(mode, rest);
    expect([manifest.modelEvidence, manifest.profile.called]).toEqual([false, false]);
    expect(manifest.notice).toMatch(/^NOT EVIDENCE OF THE MODEL/);
    const markdown = renderMarkdown(reportOf(manifest), 'name');
    expect(markdown.split('\n').slice(0, 3)).toEqual(['# Evals report name', '', `> **${manifest.notice}**`]);
    expect(markdown).toContain(`hash ${'h'.repeat(64)} (not called: ${mode === 'fake' ? 'scripted' : 'recorded'} answers)`);
  });

  it('of a live run is evidence of the model, its profile called', () => {
    expect(manifestFor('live', rest)).toMatchObject({ mode: 'live', modelEvidence: true, profile: { called: true } });
  });

  it('shows each share with its numerator and denominator, and what each metric measures', () => {
    const markdown = renderMarkdown(reportOf(manifestFor('fake', rest)), 'name');
    expect(markdown).toContain("| criticalGapRecall | — | 0/0 | the model's: critical gaps no rule covers that a model claim found / those gaps in every evaluated run |");
    expect(markdown).toContain('| costP95MicroUsd | — | n = 0 |');
  });

  it('shows a thresholded metric without a value as not evaluable, which fails', () => {
    const comparisons = [{ metric: 'cleanFalseHighAlarmRate' as const, value: null, min: null, max: 0.05, passed: null }];
    expect(renderMarkdown({ ...reportOf(manifestFor('fake', rest)), comparisons }, 'name')).toContain('| cleanFalseHighAlarmRate | — | 0/0 | ≤ 0.05 | not evaluable: fails |');
  });

  it("of a replay names its source and the source's mode", () => {
    const manifest = manifestFor('replay', { ...rest, replayOf: { file: 'golden-v1-fake-reference.json', sha256: 'e'.repeat(64), mode: 'fake' } });
    expect(renderMarkdown(reportOf(manifest), 'name')).toContain(`| Replay of | golden-v1-fake-reference.json (a fake report), sha256 ${'e'.repeat(64)} |`);
  });

  it('is replayed only with the recording whose hash it names', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mezq-evals-'));
    dirs.push(dir);
    const recording = serializeRecording({ format: RECORDING_FORMAT, mode: 'fake', dataset: { id: 'golden-v1', version: '1.0.0', sha256: 'd'.repeat(64) }, runs: [{ caseId: 'gv1-01', repetition: 1, inputSha256: 'a'.repeat(64), outputSha256: 'o'.repeat(64), reply: { content: '{}' } }] });
    const manifest = manifestFor('fake', { ...rest, recording: { file: 'name.recording.json', sha256: recording.sha256 } });
    const path = await writeReport(dir, 'name', reportOf(manifest), recording.text);
    expect(path).toBe(join(dir, 'name.json'));

    const read = await readReplay(path);
    expect(read.recording.runs.map((r) => r.caseId)).toEqual(['gv1-01']);
    expect(read.reportFile.file).toBe('name.json');

    await writeFile(join(dir, 'name.recording.json'), recording.text.replace('a'.repeat(64), 'b'.repeat(64)));
    await expect(readReplay(path)).rejects.toThrow(new ReplayError('the recording does not have the hash its report names'));
    expect(await readFile(join(dir, 'name.md'), 'utf8')).toContain('model evidence: no');
  });
});

describe('the files of a report', () => {
  const recording = serializeRecording({ format: RECORDING_FORMAT, mode: 'fake', dataset: { id: 'golden-v1', version: '1.0.0', sha256: 'd'.repeat(64) }, runs: [] });
  const written = (dir: string, name: string, replace = false) =>
    writeReport(dir, name, reportOf(manifestFor('fake', { ...rest, recording: { file: `${name}.recording.json`, sha256: recording.sha256 } })), recording.text, { replace });

  it('are named by the moment, so another run of the same day keeps the first one (C66)', () => {
    const at = (createdAt: string) => reportName({ ...manifestFor('fake', { ...rest, createdAt }) });
    expect(at('2026-12-18T10:00:00.007Z')).toBe('2026-12-18T10-00-00-007Z-fake-completion-sonnet-5-5-evaluation-1.0.0-golden-v1');
    expect(at('2026-12-18T10:00:00.007Z')).not.toBe(at('2026-12-18T10:00:00.008Z'));
  });

  it('are never written over another report; only the reference is replaced', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mezq-evals-'));
    dirs.push(dir);
    await written(dir, 'name');
    await expect(written(dir, 'name')).rejects.toThrow(/EEXIST/);
    await expect(written(dir, 'name', true)).resolves.toBe(join(dir, 'name.json'));
  });
});

describe('a replay', () => {
  const run = { caseId: 'gv1-01', repetition: 1, inputSha256: 'a'.repeat(64), outputSha256: 'o'.repeat(64) };
  const original = reportOf(manifestFor('fake', rest), [{ ...run, outcome: 'completed' } as Report['cases'][number], { caseId: 'gv1-25', repetition: 1, inputSha256: null, outcome: 'blocked_by_rules' } as Report['cases'][number]]);
  const recording: Recording = { format: RECORDING_FORMAT, mode: 'fake', dataset: { id: 'golden-v1', version: '1.0.0', sha256: 'd'.repeat(64) }, runs: [{ ...run, reply: { content: '{}' } }] };

  it('goes ahead when the report, its recording and the pipeline agree', () => {
    expect(replayRefusals(original, recording, core)).toEqual([]);
  });

  it.each([
    ['dataset', { dataset: { ...core.dataset, sha256: '1'.repeat(64) } }],
    ['dataset', { dataset: { ...core.dataset, version: '1.0.1' } }],
    ['rubric', { rubric: { ...core.rubric, sha256: '1'.repeat(64) } }],
    ['rubric', { rubric: { ...core.rubric, version: 'rubric-v2' } }],
    ['prompt', { prompt: { ...core.prompt, sha256: '1'.repeat(64) } }],
    ['prompt', { prompt: { ...core.prompt, version: 'evaluation-1.0.1' } }],
    ['outputSchema', { outputSchema: { ...core.outputSchema, sha256: '1'.repeat(64) } }],
    ['outputSchema', { outputSchema: { ...core.outputSchema, version: 'mezq.evaluation.v2' } }],
    ['retrieval', { retrieval: { ...core.retrieval, paramsSha256: '1'.repeat(64) } }],
    ['retrieval', { retrieval: { ...core.retrieval, version: 'retrieval-2' } }],
    ['profile', { profile: { ...core.profile, hash: '1'.repeat(64) } }],
    ['profile', { profile: { ...core.profile, id: 'completion-other' } }],
    ['corpus', { corpus: { ...core.corpus, sha256: '1'.repeat(64) } }],
    ['corpus', { corpus: { ...core.corpus, release: 'synthetic-corpus-2' } }],
    ['pseudonymization', { pseudonymization: { ...core.pseudonymization, termsSha256: '1'.repeat(64) } }],
    ['pseudonymization', { pseudonymization: { ...core.pseudonymization, schemeVersion: 'pseudonym-2' } }],
  ])("is refused when the report's %s is not the current one", (item, change) => {
    const changed = reportOf({ ...original.manifest, ...change }, original.cases);
    // A changed dataset also leaves the recording without its report's dataset.
    expect(replayRefusals(changed, recording, core)).toContain(`the report's ${item} is not the current one`);
  });

  it.each([
    ['another mode', { ...recording, mode: 'live' as const }, 'the recording is of another mode than its report'],
    ['another dataset', { ...recording, dataset: { ...recording.dataset, sha256: '1'.repeat(64) } }, 'the recording is of another dataset than its report'],
    ['another input', { ...recording, runs: [{ ...run, inputSha256: '1'.repeat(64), reply: null }] }, "the recording's runs are not its report's"],
    ['another output', { ...recording, runs: [{ ...run, outputSha256: '1'.repeat(64), reply: null }] }, "the recording's runs are not its report's"],
    ['a missing run', { ...recording, runs: [] }, "the recording's runs are not its report's"],
  ] as [string, Recording, string][])('is refused when the recording holds %s', (_case, changed, refusal) => {
    expect(replayRefusals(original, changed, core)).toContain(refusal);
  });

  it('is refused when the recording does not hold the repetitions its report names', () => {
    expect(replayRefusals(reportOf({ ...original.manifest, repetitions: 2 }, original.cases), recording, core)).toEqual(["the recording does not hold the report's repetitions"]);
  });
});