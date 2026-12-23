import { createHash } from 'node:crypto';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { CASE_CONTENT_SCHEMA_VERSION, caseContentV1, caseDocumentLinks, caseTransitionRequest, isContentPath, reassignCaseRequest, ruleResult } from './cases.ts';

const version = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('the content of a revision (v1)', () => {
  it('takes a draft with only its language, every other field blank', () => {
    const content = caseContentV1.parse({ header: { language: 'es' } });
    expect(content.header).toEqual({ externalReference: null, title: null, language: 'es' });
    expect(content.event.immediateActions).toEqual([]);
    expect(content.impact.patient).toEqual({ answer: null, notes: null });
    expect(content.capa.effectiveness.criterion).toBeNull();
  });

  it('takes rows left half filled in a draft: immediate actions, batches and CAPA actions', () => {
    const content = caseContentV1.parse({
      header: { language: 'es' },
      event: { immediateActions: [{}, { takenOn: '2026-08-14' }] },
      product: { batches: [{ status: 'released' }, { lot: ' ' }] },
      capa: { actions: [{ ownerFunction: 'Calidad' }, {}] },
    });
    expect(content.event.immediateActions).toEqual([
      { description: null, takenOn: null },
      { description: null, takenOn: '2026-08-14' },
    ]);
    expect(content.product.batches).toEqual([
      { lot: null, status: 'released' },
      { lot: null, status: null },
    ]);
    expect(content.capa.actions[0]).toMatchObject({ type: null, description: null, ownerFunction: 'Calidad', dueOn: null, status: null });
  });

  it('lets a case say why no immediate action applies', () => {
    const content = caseContentV1.parse({ header: { language: 'es' }, event: { immediateActionsNotApplicable: 'Detectado en la revisión documental.' } });
    expect(content.event.immediateActionsNotApplicable).toBe('Detectado en la revisión documental.');
    expect(caseContentV1.parse({ header: { language: 'es' } }).event.immediateActionsNotApplicable).toBeNull();
  });

  it('lets a case say why no CAPA applies and record its market action assessment', () => {
    const content = caseContentV1.parse({ header: { language: 'en' }, capa: { notApplicable: 'Isolated event.' }, product: { marketActionAssessment: 'No recall.' } });
    expect(content.capa.notApplicable).toBe('Isolated event.');
    expect(content.product.marketActionAssessment).toBe('No recall.');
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

describe('content schema v1', () => {
  it('is frozen: a change of fields, enums or limits is v2, a new schema beside it (CAS-D2)', () => {
    const shape = JSON.stringify(z.toJSONSchema(caseContentV1, { io: 'input', unrepresentable: 'any' }));
    expect(CASE_CONTENT_SCHEMA_VERSION).toBe(1);
    expect(createHash('sha256').update(shape).digest('hex'), 'caseContentV1 changed: write caseContentV2 instead').toBe('7359382a724c5fde843f64b8d5dfbb9078f5d2c247568e8b910cbb54b0deb8e5');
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

describe('the commands on a case the page showed', () => {
  const head = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const other = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

  it('reopen and withdraw it by its head, its state and a reason', () => {
    const request = { expectedHeadRevisionId: head, expectedState: 'evaluated', reason: 'Falta el registro de la sonda' };
    expect(caseTransitionRequest.safeParse(request).success).toBe(true);
    for (const key of Object.keys(request)) expect(caseTransitionRequest.safeParse({ ...request, [key]: undefined }).success).toBe(false);
    expect(caseTransitionRequest.safeParse({ ...request, expectedState: 'approved' }).success).toBe(false);
  });

  it('assign only what changes, each with who the page showed', () => {
    const accepted = (body: object) => reassignCaseRequest.safeParse({ ...body, reason: 'Vacaciones' }).success;
    expect(accepted({ reviewer: { expected: head, userId: other } })).toBe(true);
    expect(accepted({ approver: { expected: null, userId: other } })).toBe(true);
    expect(accepted({ approver: { expected: other, userId: null } })).toBe(true);
    expect(accepted({})).toBe(false);
    expect(accepted({ reviewer: { expected: head, userId: null } })).toBe(false);
    expect(accepted({ approver: { userId: other } })).toBe(false);
    expect(accepted({ reviewerUserId: head, approverUserId: null })).toBe(false);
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
    params: { earlier: 'event.occurredOn', earlierDate: '2026-08-14', later: 'event.detectedOn', laterDate: '2026-08-13' },
  };
  const latest = {
    ruleId: 'latest_versions',
    outcome: 'failed',
    blocking: false,
    severity: 'medium',
    findingType: 'gap',
    target: `document:${version(1)}`,
    messageKey: 'cases.rules.latest_versions.failed',
    params: { role: 'sop', latestVersionId: version(2) },
  };
  const valid = (r: object) => ruleResult.safeParse(r).success;

  it('takes the parameters its rule declares', () => {
    expect(valid(result)).toBe(true);
    expect(valid(latest)).toBe(true);
    expect(valid({ ...result, target: 'event.immediateActions[3].takenOn', params: { ...result.params, later: 'event.immediateActions[3].takenOn' } })).toBe(true);
    expect(valid({ ...result, target: 'investigation.closedOn', params: { earlier: 'investigation.closedOn', earlierDate: '2026-08-30', later: 'submittedOn', laterDate: '2026-08-21' } })).toBe(true);
  });

  it.each([
    ['a name as target', { ...result, target: 'Juan.Perez' }],
    ['a lot as target', { ...result, target: 'PF330-26-040' }],
    ['a product code as target', { ...result, target: 'PRD01' }],
    ['a path the content does not have', { ...result, target: 'event.batchLot' }],
    ['an index with a leading zero', { ...result, target: 'event.immediateActions[01].takenOn' }],
    ['a document that is not a UUID', { ...latest, target: 'document:PF330-26-040' }],
    ['a name as a field parameter', { ...result, params: { ...result.params, earlier: 'Juan.Perez' } }],
    ['a lot as a date parameter', { ...result, params: { ...result.params, laterDate: 'PF330-26-040' } }],
    ['a lot as a version parameter', { ...latest, params: { role: 'sop', latestVersionId: 'PF330-26-040' } }],
    ['a product code as a role', { ...latest, params: { role: 'PRD01', latestVersionId: version(2) } }],
    ['a parameter its rule does not declare', { ...latest, params: { role: 'sop', latestVersionId: version(2), lot: 'PF330' } }],
    ['a missing parameter', { ...latest, params: { role: 'sop' } }],
    ['parameters on a result that passed', { ...latest, outcome: 'passed', messageKey: 'cases.rules.latest_versions.passed', target: null }],
    ['a target on a result that passed', { ...latest, outcome: 'passed', messageKey: 'cases.rules.latest_versions.passed', params: {} }],
  ])('refuses %s', (_, r) => {
    expect(valid(r)).toBe(false);
  });

  it.each([
    ['event.immediateActions[49].takenOn', true],
    ['event.immediateActions[50].takenOn', false],
    ['product.batches[199].lot', true],
    ['product.batches[200].lot', false],
    ['capa.actions[99].dueOn', true],
    ['capa.actions[100].dueOn', false],
    ['capa.actions[99999].dueOn', false],
    ['event.immediateActions[]', false],
    ['event.immediateActions[].takenOn', false],
    ['capa.actions[[0]].dueOn', false],
    ['capa.actions[0]x.dueOn', false],
    ['header[0].title', false],
  ])('the path %s is a target: %s (each list up to its own maximum)', (path, expected) => {
    expect(isContentPath(path)).toBe(expected);
  });

  it('carries the blocking, severity and type of its own rule', () => {
    expect(valid({ ...result, blocking: false })).toBe(false);
    expect(valid({ ...result, severity: 'low' })).toBe(false);
    expect(valid({ ...result, findingType: 'gap' })).toBe(false);
  });

  it('names the text of its own rule and outcome', () => {
    expect(valid({ ...result, messageKey: 'cases.rules.date_order.passed' })).toBe(false);
    expect(valid({ ...result, messageKey: 'cases.rules.required_fields.failed' })).toBe(false);
  });
});
