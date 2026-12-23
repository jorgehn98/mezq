import { readdirSync, readFileSync } from 'node:fs';
import { RULE_META } from '@mezq/contracts/cases';
import { AUDIT_ACTOR_ROLES } from '@mezq/contracts/orgs';
import { describe, expect, it } from 'vitest';
import { LOCALES } from '@mezq/contracts';
import { ruleText } from '../app/org/cases/rule-text.ts';
import { messagesFor } from './index.ts';

/** Every action the cores audit on an organization's stream: the corpus' go to the platform's, which this viewer never reads. Read as text: the web imports nothing of the server. */
function auditedActions(): string[] {
  const cores = new URL('../../../server/src/cores/', import.meta.url);
  const sources = readdirSync(cores, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts') && !/(\.test|testing)\.ts$|testing\//.test(f));
  const actions = sources.flatMap((f) => [...readFileSync(new URL(f, cores), 'utf8').matchAll(/defineAction\(\s*'([^']+)'/g)].map((m) => m[1] as string));
  return [...new Set(actions)].filter((action) => !action.startsWith('corpus.')).sort();
}

describe('the catalogs', () => {
  it.each(LOCALES)('name every action the audit viewer lists and filters by (%s)', (locale) => {
    const audited = auditedActions();
    expect(audited).toContain('documents.version.downloaded');
    expect(audited.filter((action) => !(action in messagesFor(locale).app.audit.actions))).toEqual([]);
  });

  it.each(LOCALES)('show on the landing a rule finding that QA can be given, in the rule’s own words (%s)', (locale) => {
    const m = messagesFor(locale);
    // A blocking rule that fails keeps the record from being submitted: QA never decides on it.
    expect(RULE_META.minor_with_impact).toMatchObject({ blocking: false, findingType: 'contradiction' });
    expect(m.site.sample.findings[1]).toMatchObject({
      type: m.app.evaluation.kinds.contradiction,
      text: ruleText(m, locale, { ruleId: 'minor_with_impact', outcome: 'failed', target: 'impact.patient', params: {} }, () => ''),
    });
    expect(m.site.sample.findings[1]?.source).toContain(m.app.cases.fields['impact.patient']);
  });

  it('say in both languages what is assigned, and when an assignment appears in «My work»', () => {
    // Only a deviation record is assigned, to review or to approve it, and it has no due date.
    expect(messagesFor('es').app.myWork.emptyText).toMatch(/la revisión o la aprobación de un expediente de desviación/);
    expect(messagesFor('en').app.myWork.emptyText).toMatch(/the review or the approval of a deviation record/);
    expect(messagesFor('en').app.myWork.emptyText).not.toMatch(/due date|CAPA/);
  });

  it.each(LOCALES)('name every role an audit actor can act in (%s)', (locale) => {
    expect(Object.keys(messagesFor(locale).app.audit.actorRoles).sort()).toEqual([...AUDIT_ACTOR_ROLES].sort());
  });
});
