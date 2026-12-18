import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { sha256Hex } from '../../../kernel/hash.ts';
import type { CaseScore, Comparison, Metrics } from './score.ts';

// The harness' versioned report (stage E4, «Informe versionado»; EVL-D9): JSON and Markdown with a
// manifest of what was measured, and next to them the recording of the answers, which --replay
// scores again. The report carries case ids, codes, hashes, metrics and the ids of matched claims;
// the dataset's content stays out of it (the recording holds the answers, quotes included).

export const MODES = ['fake', 'replay', 'live'] as const;
export type Mode = (typeof MODES)[number];

export const REPORT_FORMAT = 'mezq.evals.report.v1';
export const RECORDING_FORMAT = 'mezq.evals.recording.v1';

/** What a run's mode means, written on every report: only a live run is evidence of the model. */
export const NOTICES: Record<Mode, string> = {
  fake: 'NOT EVIDENCE OF THE MODEL: a fake run. Every answer was scripted for the harness and served by the fake OpenRouter; the metrics check the harness, not a model.',
  replay: 'NOT EVIDENCE OF THE MODEL BY ITSELF: answers recorded by an earlier run were scored again on the current pipeline. Only the original live report is evidence of the model.',
  live: 'Live run: answers of the model through the measurement route. Evidence of the model on this dataset, under a provisional rubric until QA of the pilot sets its thresholds.',
};

/** How the provider answered one run, as the fake can serve it again (--replay). */
export type RecordedReply = {
  content?: string;
  finishReason?: string;
  provider?: string;
  costMicroUsd?: number;
  completionTokens?: number;
  /** No answer came: the call's outcome is unknown. */
  hang?: boolean;
};

export type RecordedRun = { caseId: string; repetition: number; inputSha256: string | null; reply: RecordedReply | null };

export type Recording = { format: typeof RECORDING_FORMAT; mode: Mode; dataset: { id: string; version: string; sha256: string }; runs: RecordedRun[] };

export type Manifest = {
  mode: Mode;
  /** True only for a live run; fake and replay never are (EVL-D9). */
  modelEvidence: boolean;
  notice: string;
  createdAt: string;
  commit: string;
  dataset: { id: string; version: string; sha256: string; cases: number };
  /** The scripted answers of the fake mode, when they answered. */
  fakeAnswersSha256: string | null;
  rubric: { version: string; sha256: string; thresholdStatus: string };
  adjudication: { version: string; sha256: string } | null;
  prompt: { version: string; sha256: string };
  outputSchema: { version: string; sha256: string };
  retrieval: { version: string; paramsSha256: string };
  profile: { id: string; hash: string };
  corpus: { release: string; sha256: string; passages: number };
  pseudonymization: { enabled: boolean; termCount: number; termsSha256: string; schemeVersion: string };
  repetitions: number;
  recording: { file: string; sha256: string };
  /** The report whose recording a replay scored again. */
  replayOf: { file: string; sha256: string } | null;
};

export type Report = {
  format: typeof REPORT_FORMAT;
  manifest: Manifest;
  metrics: Metrics;
  comparisons: Comparison[];
  verdict: 'pass' | 'fail' | null;
  /** Adjudication entries that matched no scored run (another input_sha256, case or gap). */
  ignoredAdjudications: number;
  cases: CaseScore[];
};

/** The manifest with what the mode decides: whether it is evidence and the notice that says so. */
export function manifestFor(mode: Mode, rest: Omit<Manifest, 'mode' | 'modelEvidence' | 'notice'>): Manifest {
  return { mode, modelEvidence: mode === 'live', notice: NOTICES[mode], ...rest };
}

/** `<date>-<mode>-<profile>-<prompt>-<dataset>`, the name of a report's files. */
export const reportName = (manifest: Pick<Manifest, 'createdAt' | 'mode' | 'profile' | 'prompt' | 'dataset'>) =>
  `${manifest.createdAt.slice(0, 10)}-${manifest.mode}-${manifest.profile.id}-${manifest.prompt.version}-${manifest.dataset.id}`;

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const show = (value: number | string | boolean | null) => (value === null ? '—' : String(value));

/** The report as Markdown: the notice first, then the manifest, the comparisons and each case. */
export function renderMarkdown(report: Report): string {
  const m = report.manifest;
  const lines = [
    `# Evals report ${reportName(m)}`,
    '',
    `> **${m.notice}**`,
    '',
    '## Manifest',
    '',
    '| Item | Value |',
    '|---|---|',
    `| Mode | ${m.mode} (model evidence: ${m.modelEvidence ? 'yes' : 'no'}) |`,
    `| Created | ${m.createdAt} |`,
    `| Commit | ${m.commit} |`,
    `| Dataset | ${m.dataset.id} ${m.dataset.version}, ${m.dataset.cases} cases, sha256 ${m.dataset.sha256} |`,
    `| Fake answers | ${m.fakeAnswersSha256 ?? '—'} |`,
    `| Rubric | ${m.rubric.version} (${m.rubric.thresholdStatus}), sha256 ${m.rubric.sha256} |`,
    `| Adjudication | ${m.adjudication ? `${m.adjudication.version}, sha256 ${m.adjudication.sha256}` : '—'} |`,
    `| Prompt | ${m.prompt.version}, sha256 ${m.prompt.sha256} |`,
    `| Output schema | ${m.outputSchema.version}, sha256 ${m.outputSchema.sha256} |`,
    `| Retrieval | ${m.retrieval.version}, parameters sha256 ${m.retrieval.paramsSha256} |`,
    `| Profile | ${m.profile.id}, hash ${m.profile.hash} |`,
    `| Corpus | ${m.corpus.release}, ${m.corpus.passages} passages, sha256 ${m.corpus.sha256} |`,
    `| Pseudonymization | ${m.pseudonymization.enabled ? `on, ${m.pseudonymization.termCount} terms, sha256 ${m.pseudonymization.termsSha256}` : 'off'} (${m.pseudonymization.schemeVersion}) |`,
    `| Repetitions | ${m.repetitions} |`,
    `| Recording | ${m.recording.file}, sha256 ${m.recording.sha256} |`,
    `| Replay of | ${m.replayOf ? `${m.replayOf.file}, sha256 ${m.replayOf.sha256}` : '—'} |`,
    '',
    `## Rubric ${m.rubric.version}: verdict ${report.verdict ?? 'none (provisional thresholds)'}`,
    '',
    '| Metric | Value | Threshold | Within |',
    '|---|---|---|---|',
    ...report.comparisons.map((c) => `| ${c.metric} | ${show(c.value)} | ${c.min !== null ? `≥ ${c.min}` : `≤ ${c.max}`} | ${show(c.passed)} |`),
    '',
    '## Metrics',
    '',
    '| Metric | Value |',
    '|---|---|',
    ...Object.entries(report.metrics).map(([k, v]) => `| ${k} | ${show(v)} |`),
    '',
    '## Cases',
    '',
    '| Case | Run | Outcome | Code | Critical gaps | Matched by | Forbidden | Abstention | Classification |',
    '|---|---|---|---|---|---|---|---|---|',
    ...report.cases.map((c) => {
      const critical = c.gaps.filter((g) => g.critical);
      const matched = c.gaps.filter((g) => g.matchedBy !== null).map((g) => `${g.id}: ${g.matchedBy}${g.adjudicated ? ' (adjudicated)' : ''}`);
      const abstention = c.abstention.length === 0 ? '—' : `${c.abstention.filter((a) => a.correct).length}/${c.abstention.length}`;
      const classification = c.classification ? `${c.classification.observed ?? '—'} (expected ${c.classification.expected})` : '—';
      return `| ${c.caseId} | ${c.repetition} | ${c.outcome} | ${c.callErrorCode ?? c.errorCode ?? '—'} | ${critical.filter((g) => g.matchedBy !== null).length}/${critical.length} | ${matched.join('; ') || '—'} | ${c.forbiddenHits.length} | ${abstention} | ${classification} |`;
    }),
    '',
  ];
  return lines.join('\n');
}

/** The recording's text and its SHA-256, what the manifest records. */
export function serializeRecording(recording: Recording): { text: string; sha256: string } {
  const text = json(recording);
  return { text, sha256: sha256Hex(text) };
}

/** Writes `<name>.json`, `<name>.md` and `<name>.recording.json` in `dir`; returns the report's path. */
export async function writeReport(dir: string, report: Report, recordingText: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const name = reportName(report.manifest);
  const path = join(dir, `${name}.json`);
  await writeFile(join(dir, report.manifest.recording.file), recordingText);
  await writeFile(path, json(report));
  await writeFile(join(dir, `${name}.md`), renderMarkdown(report));
  return path;
}

/** The recording file name of a report. */
export const recordingFile = (manifest: Pick<Manifest, 'createdAt' | 'mode' | 'profile' | 'prompt' | 'dataset'>) => `${reportName(manifest)}.recording.json`;

export class ReplayError extends Error {}

/**
 * A report and the recording next to it, for --replay: the recording must have the hash the report
 * names, so a recording edited after the run is refused.
 */
export async function readReplay(reportPath: string): Promise<{ report: Report; recording: Recording; reportFile: { file: string; sha256: string } }> {
  const text = await readFile(reportPath, 'utf8');
  const report = JSON.parse(text) as Report;
  if ((report.format as string) !== REPORT_FORMAT) throw new ReplayError('not an evals report');
  const recordingText = await readFile(join(dirname(reportPath), basename(report.manifest.recording.file)), 'utf8');
  if (sha256Hex(recordingText) !== report.manifest.recording.sha256) throw new ReplayError('the recording does not have the hash its report names');
  const recording = JSON.parse(recordingText) as Recording;
  if ((recording.format as string) !== RECORDING_FORMAT) throw new ReplayError('not an evals recording');
  return { report, recording, reportFile: { file: basename(reportPath), sha256: sha256Hex(text) } };
}