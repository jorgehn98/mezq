import type { RuleResult } from '@mezq/contracts/cases';
import { fill, type Messages } from '../../../i18n/index.ts';
import { pathLabel } from './fields.ts';

/**
 * The text of one rule result (CAS-D6): its catalog entry by rule and outcome, its parameters in
 * words (field labels, document roles, states, classifications) and its target named. Results carry
 * identifiers only; the words come from here.
 */
export function ruleText(m: Messages, result: RuleResult, documentName: (versionId: string) => string): string {
  const t = m.app.cases;
  const text = t.rules[result.ruleId][result.outcome];
  const p = result.params;
  const word = (value: string | number | undefined, labels: Record<string, string>) => (value === undefined ? '' : (labels[String(value)] ?? String(value)));
  const field = (value: string | number | undefined) => (value === undefined ? '' : pathLabel(t, String(value)));
  const target = result.target === null ? '' : result.target.startsWith('document:') ? documentName(result.target.slice('document:'.length)) : pathLabel(t, result.target);
  return fill(text, {
    target,
    role: word(p.role, t.documents.roles),
    state: word(p.state, m.app.documents.states).toLocaleLowerCase(),
    status: word(p.status, t.options.batchStatuses).toLocaleLowerCase(),
    classification: word(p.classification, t.options.classifications).toLocaleLowerCase(),
    earlier: field(p.earlier),
    later: field(p.later),
    earlierDate: String(p.earlierDate ?? ''),
    laterDate: String(p.laterDate ?? ''),
    from: String(p.from ?? ''),
    to: String(p.to ?? ''),
    days: String(p.days ?? ''),
    maxDays: String(p.maxDays ?? ''),
  });
}