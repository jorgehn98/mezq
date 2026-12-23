import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { sha256Hex } from '../../../kernel/hash.ts';
import { METRIC_LEGEND, valueOf, type CaseScore, type Comparison, type Metrics } from './score.ts';

// The harness' versioned report (stage E4, «Informe versionado»; EVL-D10): JSON and Markdown with a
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

/** One run as recorded: its input and output hashes (a replay must reproduce both) and how the provider answered. */
export type RecordedRun = { caseId: string; repetition: number; inputSha256: string | null; outputSha256: string | null; reply: RecordedReply | null };

export type Recording = { format: typeof RECORDING_FORMAT; mode: Mode; dataset: { id: string; version: string; sha256: string }; runs: RecordedRun[] };

export type Manifest = {
  mode: Mode;
  /** True only for a live run; fake and replay never are (EVL-D10). */
  modelEvidence: boolean;
  notice: string;
  createdAt: string;
  commit: string;
  dataset: { id: string; version: string; sha256: string; cases: number; labelStatus: string };
  /** The scripted answers of the fake mode, when they answered. */
  fakeAnswersSha256: string | null;
  rubric: { version: string; sha256: string; thresholdStatus: string };
  adjudication: { version: string; sha256: string } | null;
  prompt: { version: string; sha256: string };
  outputSchema: { version: string; sha256: string };
  retrieval: { version: string; paramsSha256: string };
  /** The generation profile; `called` only in a live run (fake and replay answers never reach it). */
  profile: { id: string; hash: string; called: boolean };
  corpus: { release: string; sha256: string; passages: number };
  pseudonymization: { enabled: boolean; termCount: number; termsSha256: string; schemeVersion: string };
  repetitions: number;
  recording: { file: string; sha256: string };
  /** The report whose recording a replay scored again, and its mode. */
  replayOf: { file: string; sha256: string; mode: Mode } | null;
};

export type Report = {
  format: typeof REPORT_FORMAT;
  manifest: Manifest;
  metrics: Metrics;
  comparisons: Comparison[];
  verdict: 'pass' | 'fail' | null;
  /** Adjudication entries that matched no scored run (another case, repetition, input, output or gap, or a run that did not complete). */
  ignoredAdjudications: number;
  cases: CaseScore[];
};

/** The manifest with what the mode decides: whether it is evidence, whether the profile was called, and the notice. */
export function manifestFor(mode: Mode, rest: Omit<Manifest, 'mode' | 'modelEvidence' | 'notice' | 'profile'> & { profile: { id: string; hash: string } }): Manifest {
  return { mode, modelEvidence: mode === 'live', notice: NOTICES[mode], ...rest, profile: { ...rest.profile, called: mode === 'live' } };
}

/** `<instant>-<mode>-<profile>-<prompt>-<dataset>`, the name of a run's files: its instant to the millisecond, in UTC and without colons, so no run takes the name of another. */
export const reportName = (manifest: Pick<Manifest, 'createdAt' | 'mode' | 'profile' | 'prompt' | 'dataset'>) =>
  `${manifest.createdAt.replace(/[:.]/g, '-')}-${manifest.mode}-${manifest.profile.id}-${manifest.prompt.version}-${manifest.dataset.id}`;

/** The name of the committed fake reference of a dataset, written only by --write-reference. */
export const referenceName = (datasetId: string) => `${datasetId}-fake-reference`;

/** What a replay must share with the report it replays: everything the pipeline's input or the scoring depend on. */
export type ManifestCore = Pick<Manifest, 'dataset' | 'rubric' | 'prompt' | 'outputSchema' | 'retrieval' | 'profile' | 'corpus' | 'pseudonymization'>;

const COMPARED: [string, (m: ManifestCore) => unknown[]][] = [
  ['dataset', (m) => [m.dataset.id, m.dataset.version, m.dataset.sha256]],
  ['rubric', (m) => [m.rubric.version, m.rubric.sha256]],
  ['prompt', (m) => [m.prompt.version, m.prompt.sha256]],
  ['outputSchema', (m) => [m.outputSchema.version, m.outputSchema.sha256]],
  ['retrieval', (m) => [m.retrieval.version, m.retrieval.paramsSha256]],
  ['profile', (m) => [m.profile.id, m.profile.hash]],
  ['corpus', (m) => [m.corpus.release, m.corpus.sha256]],
  ['pseudonymization', (m) => [m.pseudonymization.termsSha256, m.pseudonymization.schemeVersion]],
];

/**
 * Why a report cannot be replayed now, before anything runs (EVL-D10): each manifest item that is not
 * the current one, and any way its recording does not belong to it (mode, dataset, runs with their
 * input and output hashes, repetitions). Empty when it can.
 */
export function replayRefusals(original: Report, recording: Recording, current: ManifestCore): string[] {
  const refusals = COMPARED.filter(([, pick]) => JSON.stringify(pick(original.manifest)) !== JSON.stringify(pick(current))).map(([name]) => `the report's ${name} is not the current one`);
  const m = original.manifest;
  if (recording.mode !== m.mode) refusals.push('the recording is of another mode than its report');
  if (recording.dataset.id !== m.dataset.id || recording.dataset.version !== m.dataset.version || recording.dataset.sha256 !== m.dataset.sha256) refusals.push('the recording is of another dataset than its report');
  const runs = (list: { caseId: string; repetition: number; inputSha256: string | null; outputSha256: string | null }[]) =>
    JSON.stringify(list.map((r) => `${r.caseId}#${r.repetition}:${r.inputSha256}:${r.outputSha256}`).sort());
  if (runs(recording.runs) !== runs(original.cases.filter((c) => c.outcome !== 'blocked_by_rules'))) refusals.push("the recording's runs are not its report's");
  if (Math.max(0, ...recording.runs.map((r) => r.repetition)) !== m.repetitions) refusals.push("the recording does not hold the report's repetitions");
  return refusals;
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const show = (value: number | string | boolean | null) => (value === null ? '—' : String(value));
const basisOf = (metric: Metrics[keyof Metrics]) => (typeof metric === 'number' ? '' : 'samples' in metric ? `n = ${metric.samples}` : `${metric.numerator}/${metric.denominator}`);
const short = (hash: string | null) => (hash === null ? '—' : hash.slice(0, 12));

/** The report as Markdown: the notice first, then the manifest, the comparisons, the metrics with their basis and legend, and each run. */
export function renderMarkdown(report: Report, name: string): string {
  const m = report.manifest;
  const metrics = report.metrics;
  const basisFor = (metric: Comparison['metric']) => basisOf(metrics[metric]);
  const lines = [
    `# Evals report ${name}`,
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
    `| Dataset | ${m.dataset.id} ${m.dataset.version}, ${m.dataset.cases} cases, labels ${m.dataset.labelStatus}, sha256 ${m.dataset.sha256} |`,
    `| Fake answers | ${m.fakeAnswersSha256 ?? '—'} |`,
    `| Rubric | ${m.rubric.version} (${m.rubric.thresholdStatus}), sha256 ${m.rubric.sha256} |`,
    `| Adjudication | ${m.adjudication ? `${m.adjudication.version}, sha256 ${m.adjudication.sha256}` : '—'} |`,
    `| Prompt | ${m.prompt.version}, sha256 ${m.prompt.sha256} |`,
    `| Output schema | ${m.outputSchema.version}, sha256 ${m.outputSchema.sha256} |`,
    `| Retrieval | ${m.retrieval.version}, parameters sha256 ${m.retrieval.paramsSha256} |`,
    `| Profile | ${m.profile.id}, hash ${m.profile.hash}${m.profile.called ? '' : ` (not called: ${m.mode === 'fake' ? 'scripted' : 'recorded'} answers)`} |`,
    `| Corpus | ${m.corpus.release}, ${m.corpus.passages} passages, sha256 ${m.corpus.sha256} |`,
    `| Pseudonymization | ${m.pseudonymization.enabled ? `on, ${m.pseudonymization.termCount} terms, sha256 ${m.pseudonymization.termsSha256}` : 'off'} (${m.pseudonymization.schemeVersion}) |`,
    `| Repetitions | ${m.repetitions} |`,
    `| Recording | ${m.recording.file}, sha256 ${m.recording.sha256} |`,
    `| Replay of | ${m.replayOf ? `${m.replayOf.file} (a ${m.replayOf.mode} report), sha256 ${m.replayOf.sha256}` : '—'} |`,
    '',
    `## Rubric ${m.rubric.version}: verdict ${report.verdict ?? 'none (provisional thresholds)'}`,
    '',
    '| Metric | Value | Basis | Threshold | Within |',
    '|---|---|---|---|---|',
    // A thresholded metric without a value cannot be judged: it does not pass (compare()).
    ...report.comparisons.map((c) => `| ${c.metric} | ${show(c.value)} | ${basisFor(c.metric)} | ${c.min !== null ? `≥ ${c.min}` : `≤ ${c.max}`} | ${c.passed === null ? 'not evaluable: fails' : String(c.passed)} |`),
    '',
    '## Metrics',
    '',
    '| Metric | Value | Basis | What it measures |',
    '|---|---|---|---|',
    ...(Object.keys(metrics) as (keyof Metrics)[]).map((k) => `| ${k} | ${show(valueOf(metrics[k]))} | ${basisOf(metrics[k])} | ${METRIC_LEGEND[k]} |`),
    '',
    '## Runs',
    '',
    'Critical gaps: found by the model / those no rule covers; covered by a rule / those with a rule anchor. Adjudication entries name a run by case, repetition and the input and output hashes (full in the JSON).',
    '',
    '| Case | Rep. | Outcome | Code | Critical (model) | Critical (rule) | Found | Forbidden | Abstention | Classification | Input | Output |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...report.cases.map((c) => {
      const model = c.gaps.filter((g) => g.critical && !g.ruleCovered);
      const rule = c.gaps.filter((g) => g.critical && g.ruleCovered);
      const found = c.gaps.flatMap((g) => [g.byModel && `${g.id}: ${g.byModel}${g.modelSeverity ? ` (${g.modelSeverity})` : ''}`, g.byRule && `${g.id}: ${g.byRule}`].filter((x): x is string => Boolean(x)));
      const abstention = c.abstention.length === 0 ? '—' : `${c.abstention.filter((a) => a.correct).length}/${c.abstention.length}`;
      const classification = c.classification ? `${c.classification.observed ?? '—'} (expected ${c.classification.expected})` : '—';
      return `| ${c.caseId} | ${c.repetition} | ${c.outcome} | ${c.callErrorCode ?? c.errorCode ?? '—'} | ${model.filter((g) => g.byModel !== null).length}/${model.length} | ${rule.filter((g) => g.byRule !== null).length}/${rule.length} | ${found.join('; ') || '—'} | ${c.forbiddenHits.join(', ') || '—'} | ${abstention} | ${classification} | ${short(c.inputSha256)} | ${short(c.outputSha256)} |`;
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

/**
 * Writes `<name>.json`, `<name>.md` and the recording the manifest names in `dir`; returns the
 * report's path. It never writes over another report, whose answers may have been paid for: only the
 * committed reference is replaced (`replace`).
 */
export async function writeReport(dir: string, name: string, report: Report, recordingText: string, { replace = false } = {}): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${name}.json`);
  const options = { flag: replace ? 'w' : 'wx' };
  await writeFile(join(dir, report.manifest.recording.file), recordingText, options);
  await writeFile(path, json(report), options);
  await writeFile(join(dir, `${name}.md`), renderMarkdown(report, name), options);
  return path;
}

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