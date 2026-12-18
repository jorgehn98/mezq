// The evals harness of stage E4 (EVL-D10): every case of the golden-v1 dataset through the
// evaluations core on the local stack (`pnpm db:start`), scored against rubric-v1, with a report in
// JSON and Markdown and the recording of its answers.
//
//   pnpm evals --fake [--answers conservative] [--repeat N] [--adjudication <file>] [--out <dir>]
//   pnpm evals --fake --write-reference   (replaces evals/reference/, the committed reference)
//   pnpm evals --replay <report.json> [--adjudication <file>] [--out <dir>]
//   pnpm evals --live   (T25: refused)
//
// Reports go to evals/reports/ by default (fake and replay ones are ignored by git); only
// --write-reference touches the reference that evals.db.test.ts replays.
//
// --fake answers each case with its scripted answer on the fake OpenRouter (some broken on purpose);
// --replay serves again the answers a report recorded and refuses to score when a case's input
// changed (input_sha256: another prompt, retrieval or dataset). Neither is evidence of the model, and
// both reports say so. --live, the model's own answers through a measurement key, is T25's: it is
// refused here before anything connects. Nothing of the dataset is printed: case ids, states and
// metrics only. Exit codes: 0 report written, 1 replay refused or dataset error, 2 usage.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const usageLine = 'usage: pnpm evals --fake [--answers conservative] [--repeat N] [--write-reference] | --replay <report.json> [--adjudication <file>] [--out <dir>]';
function usage(message) {
  console.error(`evals: ${message}`);
  process.exit(2);
}

let options;
try {
  ({ values: options } = parseArgs({
    options: {
      fake: { type: 'boolean' },
      replay: { type: 'string' },
      live: { type: 'boolean' },
      repeat: { type: 'string' },
      adjudication: { type: 'string' },
      out: { type: 'string' },
      'write-reference': { type: 'boolean' },
      answers: { type: 'string' },
    },
  }));
} catch {
  usage(usageLine);
}
const modes = ['fake', 'replay', 'live'].filter((m) => options[m] !== undefined);
if (modes.length !== 1) usage(usageLine);
if (options.live) {
  // A live run needs a measurement key (KNW-D6, AI-D7) and is T25's; nothing connects before this.
  if (!process.env.OPENROUTER_API_KEY) usage("live runs need --live and OPENROUTER_API_KEY, a measurement key (only with the owner's authorization; T25)");
  usage('live runs are not implemented yet (T25): use --fake or --replay');
}
const repetitions = options.repeat === undefined ? 1 : Number(options.repeat);
if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 5) usage('--repeat takes 1 to 5');
if (options.replay && options.repeat !== undefined) usage('--replay repeats what its recording holds');
const reference = options['write-reference'] === true;
if (reference && (!options.fake || options.out !== undefined || options.repeat !== undefined || options.adjudication !== undefined || options.answers !== undefined)) usage('--write-reference takes --fake alone');
if (options.answers !== undefined && (!options.fake || options.answers !== 'conservative')) usage('--answers takes conservative, with --fake');

const { evaluate, DatasetError, ReplayRefused } = await import('../apps/server/src/cores/evaluations/evals/run.ts');
const { AdjudicationError } = await import('../apps/server/src/cores/evaluations/evals/score.ts');
const { readReplay, ReplayError } = await import('../apps/server/src/cores/evaluations/evals/report.ts');

function commitOf() {
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim() !== '';
    return dirty ? `${head}-dirty` : head;
  } catch {
    return 'unknown';
  }
}

try {
  const replayReport = options.replay ? await readReplay(options.replay) : undefined;
  const outDir = options.out ?? fileURLToPath(new URL('../apps/server/src/cores/evaluations/evals/reports/', import.meta.url));
  const { path, report } = await evaluate({
    mode: options.fake ? 'fake' : 'replay',
    outDir,
    reference,
    answers: options.answers === 'conservative' ? 'conservative' : 'scripted',
    commit: commitOf(),
    replayReport,
    repetitions,
    adjudicationPath: options.adjudication,
    log: (line) => console.log(line),
  });
  console.log(report.manifest.notice);
  for (const [metric, value] of Object.entries(report.metrics)) console.log(`${metric}=${typeof value === 'number' ? value : (value.value ?? 'null')}`);
  console.log(`verdict=${report.verdict ?? 'null'} (${report.manifest.rubric.version}, ${report.manifest.rubric.thresholdStatus})`);
  console.log(`report: ${path}`);
  process.exit(0);
} catch (error) {
  if (error instanceof ReplayRefused || error instanceof ReplayError || error instanceof DatasetError || error instanceof AdjudicationError) {
    const kind = error instanceof DatasetError ? 'dataset error' : error instanceof AdjudicationError ? 'adjudication refused' : 'replay refused';
    console.error(`evals: ${kind}: ${error.message}`);
    process.exit(1);
  }
  throw error;
}
