import type { RuleResult } from '@mezq/contracts/cases';
import type { Locale } from '@mezq/contracts';
import { fill, type Messages } from '../../../i18n/index.ts';
import { formatDay } from '../../format.ts';
import { pathLabel } from './fields.ts';

/**
 * The text of one rule result (CAS-D6): its catalog entry by rule and outcome, its parameters in
 * words (field labels, document roles, states, classifications, days in the interface language) and
 * its target named. Results carry identifiers only; the words come from here. An evaluation's rule
 * finding (E4) is said with the same words.
 */
export function ruleText(m: Messages, locale: Locale, result: Pick<RuleResult, 'ruleId' | 'outcome' | 'params' | 'target'>, documentName: (versionId: string) => string): string {
  const t = m.app.cases;
  const text = t.rules[result.ruleId][result.outcome];
  const p = result.params;
  const word = (value: string | number | undefined, labels: Record<string, string>) => (value === undefined ? '' : (labels[String(value)] ?? String(value)));
  const day = (value: string | number | undefined) => (value === undefined ? '' : formatDay(locale, String(value)));
  const field = (value: string | number | undefined) => (value === undefined ? '' : pathLabel(t, String(value)));
  const target = result.target === null ? '' : result.target.startsWith('document:') ? documentName(result.target.slice('document:'.length)) : pathLabel(t, result.target);
  return fill(text, {
    target,
    role: word(p.role, t.documents.roles),
    state: word(p.state, m.app.documents.states),
    status: word(p.status, t.options.batchStatuses).toLocaleLowerCase(),
    classification: word(p.classification, t.options.classifications).toLocaleLowerCase(),
    earlier: field(p.earlier),
    later: field(p.later),
    earlierDate: day(p.earlierDate),
    laterDate: day(p.laterDate),
    // As stored: a mistyped year (0026) reads as a right one in the short form.
    date: String(p.date ?? ''),
    min: day(p.min),
    max: day(p.max),
    from: day(p.from),
    to: day(p.to),
    days: String(p.days ?? ''),
    maxDays: String(p.maxDays ?? ''),
  });
}