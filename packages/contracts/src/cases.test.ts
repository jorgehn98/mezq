import { describe, expect, it } from 'vitest';
import { caseContentV1, caseDocumentLinks, ruleResult } from './cases.ts';

const version = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('the content of a revision (v1)', () => {
  it('takes a draft with only its language, every other field blank', () => {
    const content = caseContentV1.parse({ header: { language: 'es' } });
    expect(content.header).toEqual({ externalReference: null, title: null, language: 'es' });
    expect(content.event.immediateActions).toEqual([]);
    expect(content.impact.patient).toEqual({ answer: null, notes: null });
    expect(content.capa.effectiveness.criterion).toBeNull();
  });

  it('reads a blank field as left out, so "missing" has one form', () => {
    const content = caseContentV1.parse({ header: { language: 'en', title: '   ' }, event: { description: '', occurredOn: '' } });
    expect(content.header.title).toBeNull();
    expect(content.event.description).toBeNull();
    expect(content.event.occurredOn).toBeNull();
  });

  it('keeps line breaks in long text and refuses other control characters', () => {
    expect(caseContentV1.parse({ header: { language: 'es' }, event: { description: 'Línea 1\nLínea 2' } }).event.description).toBe('Línea 1\nLínea 2');
    expect(caseContentV1.safeParse({ header: { language: 'es' }, event: { description: 'a\u0000b' } }).success).toBe(false);
    expect(caseContentV1.safeParse({ header: { language: 'es', title: 'a\nb' } }).success).toBe(false);
  });

  it('refuses unknown fields, impossible dates and a language other than es or en', () => {
    expect(caseContentV1.safeParse({ header: { language: 'es' }, extra: 1 }).success).toBe(false);
    expect(caseContentV1.safeParse({ header: { language: 'es' }, event: { occurredOn: '2026-02-30' } }).success).toBe(false);
    expect(caseContentV1.safeParse({ header: { language: 'fr' } }).success).toBe(false);
  });
});

describe('the documents of a revision', () => {
  it('holds each version once and at most one deviation report, investigation report and CAPA plan', () => {
    const ok = [
      { role: 'deviation_report', versionId: version(1) },
      { role: 'evidence', versionId: version(2), evidenceKind: 'batch_record' },
      { role: 'evidence', versionId: version(3), evidenceKind: 'other' },
      { role: 'sop', versionId: version(4) },
      { role: 'sop', versionId: version(5) },
    ];
    expect(caseDocumentLinks.safeParse(ok).success).toBe(true);
    expect(caseDocumentLinks.safeParse([...ok, { role: 'sop', versionId: version(1) }]).success).toBe(false);
    expect(caseDocumentLinks.safeParse([...ok, { role: 'deviation_report', versionId: version(9) }]).success).toBe(false);
  });

  it('gives a kind to evidence and only to evidence', () => {
    expect(caseDocumentLinks.safeParse([{ role: 'evidence', versionId: version(1) }]).success).toBe(false);
    expect(caseDocumentLinks.safeParse([{ role: 'sop', versionId: version(1), evidenceKind: 'other' }]).success).toBe(false);
  });
});

describe('a rule result', () => {
  const result = {
    ruleId: 'date_order',
    outcome: 'failed',
    blocking: true,
    severity: 'high',
    findingType: 'contradiction',
    target: 'event.detectedOn',
    messageKey: 'cases.rules.date_order.failed',
    params: { field: 'event.detectedOn', before: 'event.occurredOn', date: '2026-08-13' },
  };

  it('carries identifiers, dates and codes as parameters, never text', () => {
    expect(ruleResult.safeParse(result).success).toBe(true);
    expect(ruleResult.safeParse({ ...result, params: { value: 'Temperatura fuera de rango' } }).success).toBe(false);
    expect(ruleResult.safeParse({ ...result, target: 'the title' }).success).toBe(false);
  });

  it('names the text of its own rule and outcome', () => {
    expect(ruleResult.safeParse({ ...result, messageKey: 'cases.rules.date_order.passed' }).success).toBe(false);
    expect(ruleResult.safeParse({ ...result, messageKey: 'cases.rules.required_fields.failed' }).success).toBe(false);
  });
});