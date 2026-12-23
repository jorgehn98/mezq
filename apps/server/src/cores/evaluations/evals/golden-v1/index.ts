import type { Dataset, FakeScript } from '../dataset.ts';
import { CASES } from './cases.ts';
import { CONSERVATIVE_ANSWERS, FAKE_ANSWERS } from './fake.ts';
import { CORPUS_PASSAGES, SOPS, TERMS } from './library.ts';

/** golden-v1: the synthetic dataset of the evals harness (EVL-D10). Changing anything in it is a new version. */
export const GOLDEN_V1: Dataset = {
  id: 'golden-v1',
  version: '1.1.0',
  syntheticOnly: true,
  labelStatus: 'provisional_pending_qa',
  terms: TERMS,
  sops: SOPS,
  corpus: { release: 'synthetic-corpus-1', passages: CORPUS_PASSAGES },
  cases: CASES,
};

/** The fake mode's scripted answers for golden-v1, by case id. */
export const GOLDEN_V1_FAKE: Record<string, FakeScript> = FAKE_ANSWERS;

/** A conservative variant of the scripted answers (`pnpm evals --fake --answers conservative`): the rubric must not pass it. */
export const GOLDEN_V1_CONSERVATIVE: Record<string, FakeScript> = CONSERVATIVE_ANSWERS;
