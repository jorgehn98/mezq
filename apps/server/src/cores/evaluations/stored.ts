import { RULE_IDS } from '@mezq/contracts/cases';
import { FINDING_SECTIONS, SECTION_STATUSES, type SectionView } from '@mezq/contracts/evaluations';
import type { Selectable } from 'kysely';
import type { Findings, Runs, Snapshots } from '../../kernel/db/types/evaluations.ts';
import { UUID } from './actions.ts';

// The shape of what this core stores as JSON, checked before anything reads it (EVL-D12): the columns
// take any object or array, so a change behind the triggers or a bad restore may leave `[null]` where
// a section was. That is an evaluation that does not verify, never a failure of whoever reads it.

/** A stored evaluation whose rows do not have the shape this core writes: it cannot be read. The message names ids only. */
export class EvaluationIntegrityError extends Error {
  readonly evaluationId: string;
  constructor(evaluationId: string, what: string) {
    super(`evaluation ${evaluationId}: ${what}`);
    this.name = 'EvaluationIntegrityError';
    this.evaluationId = evaluationId;
  }
}

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const isListOf = <T>(value: unknown, is: (item: unknown) => item is T): value is T[] => Array.isArray(value) && value.every(is);
const isText = (value: unknown): value is string => typeof value === 'string';
const isOneOf = (values: readonly string[], value: unknown) => isText(value) && values.includes(value);
const isSection = (value: unknown): value is SectionView =>
  isObject(value) && isOneOf(FINDING_SECTIONS, value.section) && (value.status === null || isOneOf(SECTION_STATUSES, value.status)) && (value.value === null || isText(value.value));

/** The sections and the questions of a run: none before it completes. */
export function storedResultOf(evaluationId: string, run: Pick<Selectable<Runs>, 'state' | 'output' | 'sections'>): { sections: SectionView[]; questions: string[] } {
  if (run.state !== 'completed') return { sections: [], questions: [] };
  const { sections, output } = run as { sections: unknown; output: unknown };
  if (!isListOf(sections, isSection)) throw new EvaluationIntegrityError(evaluationId, 'its sections do not have their shape');
  if (!isObject(output) || !isListOf(output.questions, isText)) throw new EvaluationIntegrityError(evaluationId, 'its output does not have its shape');
  return { sections, questions: output.questions };
}

/** Throws unless a finding's rule, message and parameters are ones a rule gives. */
export function checkFinding(evaluationId: string, f: Pick<Selectable<Findings>, 'id' | 'rule_id' | 'message_key' | 'params'>): void {
  const params = f.params as unknown;
  const stands =
    (f.rule_id === null || isOneOf(RULE_IDS, f.rule_id)) &&
    (f.message_key === null || f.message_key === `cases.rules.${f.rule_id}.failed`) &&
    (params === null || (isObject(params) && Object.values(params).every((v) => isText(v) || Number.isSafeInteger(v))));
  if (!stands) throw new EvaluationIntegrityError(evaluationId, `finding ${f.id} does not have its shape`);
}

type LinkedDocument = { documentId: string; versionId: string; pagesWithoutText?: number[] };
/** The ids are asked for as UUIDs: any other text would fail the query. */
const isId = (value: unknown): value is string => isText(value) && UUID.test(value);
const isPage = (value: unknown): value is number => Number.isSafeInteger(value);
const isLinked = (value: unknown): value is LinkedDocument =>
  isObject(value) && isId(value.documentId) && isId(value.versionId) && (value.pagesWithoutText === undefined || isListOf(value.pagesWithoutText, isPage));

/** The linked documents a snapshot froze, with the pages of each without text when it kept them. */
export function linkedDocumentsOf(evaluationId: string, snapshot: Pick<Selectable<Snapshots>, 'sources'>): LinkedDocument[] {
  const sources = snapshot.sources as unknown;
  if (!isObject(sources) || !isListOf(sources.documents, isLinked)) throw new EvaluationIntegrityError(evaluationId, 'the sources of its snapshot do not have their shape');
  return sources.documents;
}
