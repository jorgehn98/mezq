import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { manifestFor, readReplay, recordingFile, RECORDING_FORMAT, renderMarkdown, ReplayError, serializeRecording, writeReport, type Report } from './report.ts';
import { compare, metricsOf } from './score.ts';

// The report's contract (EVL-D9): only a live run is evidence of the model and every other report
// says so first; a replay reads a report's recording only with the hash the report names.

const dirs: string[] = [];
afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

const base = {
  createdAt: '2026-12-18T10:00:00.000Z',
  commit: 'abc123',
  dataset: { id: 'golden-v1', version: '1.0.0', sha256: 'd'.repeat(64), cases: 26 },
  fakeAnswersSha256: null,
  rubric: { version: 'rubric-v1', sha256: 'r'.repeat(64), thresholdStatus: 'provisional_pending_qa' },
  adjudication: null,
  prompt: { version: 'evaluation-1.0.0', sha256: 'p'.repeat(64) },
  outputSchema: { version: 'mezq.evaluation.v1', sha256: 's'.repeat(64) },
  retrieval: { version: 'retrieval-1', paramsSha256: 'q'.repeat(64) },
  profile: { id: 'completion-sonnet-5-5', hash: 'h'.repeat(64) },
  corpus: { release: 'synthetic-corpus-1', sha256: 'c'.repeat(64), passages: 44 },
  pseudonymization: { enabled: true, termCount: 3, termsSha256: 't'.repeat(64), schemeVersion: 'pseudonym-1' },
  repetitions: 1,
  recording: { file: 'x.recording.json', sha256: '0'.repeat(64) },
  replayOf: null,
};

describe('a report', () => {
  it.each(['fake', 'replay'] as const)('of a %s run is never evidence of the model, and says so first', (mode) => {
    const manifest = manifestFor(mode, base);
    expect(manifest.modelEvidence).toBe(false);
    expect(manifest.notice).toMatch(/^NOT EVIDENCE OF THE MODEL/);
    const metrics = metricsOf(0, [], new Map());
    const report: Report = { format: 'mezq.evals.report.v1', manifest, metrics, ...compare(metrics, { version: 'r', thresholdStatus: 'provisional_pending_qa', thresholds: { criticalGapRecall: {}, citationValidity: {}, schemaFailureRate: {}, truncationRate: {}, cleanFalseHighAlarmRate: {}, costP95MicroUsd: {} }, informational: [], note: '' }), ignoredAdjudications: 0, cases: [] };
    expect(renderMarkdown(report).split('\n').slice(0, 3)).toEqual([`# Evals report 2026-12-18-${mode}-completion-sonnet-5-5-evaluation-1.0.0-golden-v1`, '', `> **${manifest.notice}**`]);
  });

  it('of a live run is evidence of the model', () => {
    expect(manifestFor('live', base)).toMatchObject({ mode: 'live', modelEvidence: true });
  });

  it('is replayed only with the recording whose hash it names', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mezq-evals-'));
    dirs.push(dir);
    const recording = serializeRecording({ format: RECORDING_FORMAT, mode: 'fake', dataset: { id: 'golden-v1', version: '1.0.0', sha256: 'd'.repeat(64) }, runs: [{ caseId: 'gv1-01', repetition: 1, inputSha256: 'a'.repeat(64), reply: { content: '{}' } }] });
    const file = recordingFile({ ...base, mode: 'fake' });
    const manifest = manifestFor('fake', { ...base, recording: { file, sha256: recording.sha256 } });
    const metrics = metricsOf(0, [], new Map());
    const report: Report = { format: 'mezq.evals.report.v1', manifest, metrics, comparisons: [], verdict: null, ignoredAdjudications: 0, cases: [] };
    const path = await writeReport(dir, report, recording.text);
    expect(path).toBe(join(dir, '2026-12-18-fake-completion-sonnet-5-5-evaluation-1.0.0-golden-v1.json'));

    const read = await readReplay(path);
    expect(read.recording.runs).toEqual([{ caseId: 'gv1-01', repetition: 1, inputSha256: 'a'.repeat(64), reply: { content: '{}' } }]);
    expect(read.reportFile.file).toBe('2026-12-18-fake-completion-sonnet-5-5-evaluation-1.0.0-golden-v1.json');

    await writeFile(join(dir, file), recording.text.replace('a'.repeat(64), 'b'.repeat(64)));
    await expect(readReplay(path)).rejects.toThrow(new ReplayError('the recording does not have the hash its report names'));
    expect(await readFile(join(dir, '2026-12-18-fake-completion-sonnet-5-5-evaluation-1.0.0-golden-v1.md'), 'utf8')).toContain('model evidence: no');
  });
});