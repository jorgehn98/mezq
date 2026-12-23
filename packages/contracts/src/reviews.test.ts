import { describe, expect, it } from 'vitest';
import { hasVisibleText, reasonText } from './auth.ts';
import { decisionRequest, manualFindingRequest, retractionRequest, returnRequest, signRequest } from './reviews.ts';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const EVALUATION = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const finding = { kind: 'finding', findingId: ID } as const;
const proposal = (section: string) => ({ kind: 'proposal', section });
const decision = (extra: Record<string, unknown>) => ({ target: finding, expectedDecisionId: null, decision: 'accepted', ...extra });
const manual = (citations: unknown[], extra: Record<string, unknown> = {}) => ({
  idempotencyKey: ID,
  section: 'root_cause',
  kind: 'gap',
  severity: 'medium',
  statement: 'The investigation does not assess the other batches.',
  citations,
  ...extra,
});
const cite = (quote: string, ref = 'P012') => ({ evaluationId: EVALUATION, ref, quote });
/** The issues' messages: the refusal each one stands for. */
const refusals = (value: unknown) => decisionRequest.safeParse(value).error?.issues.map((i) => i.message) ?? [];

// Each request with the verdict stage E5 gives it.
const DECISIONS: [string, unknown, boolean][] = [
  ['accepting without a comment', decision({}), true],
  ['accepting with a comment', decision({ comment: 'Matches the batch record.' }), true],
  ['the first decision names no previous one', decision({ expectedDecisionId: ID }), true],
  ['the previous decision is required, null or not', { target: finding, decision: 'accepted' }, false],
  ['rejecting with a comment', decision({ decision: 'rejected', comment: 'Not relevant to this batch.' }), true],
  ['rejecting without a comment', decision({ decision: 'rejected' }), false],
  ['rejecting with an empty comment', decision({ decision: 'rejected', comment: '' }), false],
  ['rejecting with a comment of spaces', decision({ decision: 'rejected', comment: '   ' }), false],
  ['correcting a finding with its statement', decision({ decision: 'corrected', comment: 'Wording.', correctedStatement: 'The CAPA lacks an owner.' }), true],
  ['correcting a finding with statement and severity', decision({ decision: 'corrected', comment: 'Lower.', correctedStatement: 'Minor gap.', correctedSeverity: 'low' }), true],
  ['correcting a severity without a statement', decision({ decision: 'corrected', comment: 'Lower.', correctedSeverity: 'low' }), false],
  ['correcting without a comment', decision({ decision: 'corrected', correctedStatement: 'The CAPA lacks an owner.' }), false],
  ['a statement of 400 characters', decision({ decision: 'corrected', comment: 'x', correctedStatement: 's'.repeat(400) }), true],
  ['a statement of 401 characters', decision({ decision: 'corrected', comment: 'x', correctedStatement: 's'.repeat(401) }), false],
  ['a statement of two lines', decision({ decision: 'corrected', comment: 'x', correctedStatement: 'one\ntwo' }), false],
  ['a value on a finding', decision({ decision: 'corrected', comment: 'x', correctedStatement: 'y', correctedValue: 'major' }), false],
  ['a correction on an acceptance', decision({ correctedStatement: 'y' }), false],
  ['correcting a classification to another of its values', { ...decision({ decision: 'corrected', comment: 'x', correctedValue: 'critical' }), target: proposal('classification') }, true],
  ['correcting a classification to a value of another section', { ...decision({ decision: 'corrected', comment: 'x', correctedValue: 'weak' }), target: proposal('classification') }, false],
  ['correcting a root cause strength', { ...decision({ decision: 'corrected', comment: 'x', correctedValue: 'weak' }), target: proposal('root_cause') }, true],
  ['correcting a proposal without a value', { ...decision({ decision: 'corrected', comment: 'x' }), target: proposal('capa') }, false],
  ['correcting a proposal with a statement', { ...decision({ decision: 'corrected', comment: 'x', correctedValue: 'inadequate', correctedStatement: 'y' }), target: proposal('capa') }, false],
  ['a proposal of a section without a value', { ...decision({}), target: proposal('impact') }, false],
  ['an unknown decision', decision({ decision: 'approved' }), false],
];

const MANUAL: [string, unknown, boolean][] = [
  ['one citation', manual([cite('a'.repeat(20))]), true],
  ['two citations', manual([cite('a'.repeat(20)), cite('b'.repeat(240), 'P999')]), true],
  ['no citation', manual([]), false],
  ['three citations', manual([cite('a'.repeat(20)), cite('b'.repeat(20)), cite('c'.repeat(20))]), false],
  ['a quote of 19 code points', manual([cite('a'.repeat(19))]), false],
  ['a quote of 240 code points', manual([cite('a'.repeat(240))]), true],
  ['a quote of 241 code points', manual([cite('a'.repeat(241))]), false],
  // An astral character is two UTF-16 units but one code point, as the model's quotes count (EVL-D4).
  ['a quote of 19 astral characters', manual([cite('𝔸'.repeat(19))]), false],
  ['a quote of 240 astral characters', manual([cite('𝔸'.repeat(240))]), true],
  ['a quote of 241 astral characters', manual([cite('𝔸'.repeat(241))]), false],
  ['a quote with a lone surrogate', manual([cite(`${'a'.repeat(20)}\ud800`)]), false],
  ['a handle of two digits', manual([cite('a'.repeat(20), 'P01')]), false],
  ['a handle of four digits', manual([cite('a'.repeat(20), 'P1000')]), false],
  ['a handle in lower case', manual([cite('a'.repeat(20), 'p001')]), false],
  ['a citation without its evaluation', manual([{ ref: 'P001', quote: 'a'.repeat(20) }]), false],
  ['an empty statement', manual([cite('a'.repeat(20))], { statement: '  ' }), false],
  ['a statement of 401 characters', manual([cite('a'.repeat(20))], { statement: 's'.repeat(401) }), false],
  ['an unknown section', manual([cite('a'.repeat(20))], { section: 'summary' }), false],
  ['a finding without its key', manual([cite('a'.repeat(20))], { idempotencyKey: undefined }), false],
];

/** Characters that leave a text looking empty: zero width space, word joiner, soft hyphen, direction override, Hangul fillers, a variation selector, blank braille. */
const INVISIBLE = ['\u200B', '\u2060', '\u00AD', '\u202E', '\u3164', '\u115F', '\uFE0F', '\u2800', '\u200B \u00A0\uFEFF'];

describe('a mandatory text', () => {
  it.each(INVISIBLE)('with nothing to see is refused as missing (%j)', (text) => {
    expect(reasonText.safeParse(text).success).toBe(false);
    expect(refusals(decision({ decision: 'rejected', comment: text }))).toEqual(['comment_required']);
    expect(refusals(decision({ decision: 'corrected', comment: 'x', correctedStatement: text }))).toEqual(['invalid_correction']);
    expect(manualFindingRequest.safeParse(manual([cite('a'.repeat(20))], { statement: text })).success).toBe(false);
    expect(returnRequest.safeParse({ expectedSubmissionId: ID, reason: text }).success).toBe(false);
    expect(retractionRequest.parse({ reason: text })).toEqual({ reason: undefined });
  });

  it('with something to see is taken in any script, invisible characters inside it included', () => {
    for (const text of ['.', 'Falta la firma', 'soft\u00ADhyphen', 'שלום', '漢字', '✓', '👩\u200D🔬', 'é']) expect([text, hasVisibleText(text), reasonText.safeParse(text).success]).toEqual([text, true, true]);
  });
});

describe('review requests', () => {
  it.each(DECISIONS)('decision: %s', (_, value, valid) => {
    expect(decisionRequest.safeParse(value).success).toBe(valid);
  });

  it.each(MANUAL)('manual finding: %s', (_, value, valid) => {
    expect(manualFindingRequest.safeParse(value).success).toBe(valid);
  });

  // Each refusal with the code REV-D2 gives it, as the issue's message.
  it.each<[string, unknown, string[]]>([
    ['a rejection without a comment', decision({ decision: 'rejected' }), ['comment_required']],
    ['a rejection with an empty comment', decision({ decision: 'rejected', comment: '' }), ['comment_required']],
    ['a rejection with a blank comment', decision({ decision: 'rejected', comment: ' \t ' }), ['comment_required']],
    ['a correction with a blank comment', decision({ decision: 'corrected', comment: '  ', correctedStatement: 'y' }), ['comment_required']],
    ['a severity without a statement', decision({ decision: 'corrected', comment: 'x', correctedSeverity: 'low' }), ['invalid_correction']],
    ['a blank statement', decision({ decision: 'corrected', comment: 'x', correctedStatement: '   ' }), ['invalid_correction']],
    ['a statement too long', decision({ decision: 'corrected', comment: 'x', correctedStatement: 's'.repeat(401) }), ['invalid_correction']],
    ['a statement of two lines', decision({ decision: 'corrected', comment: 'x', correctedStatement: 'one\ntwo' }), ['invalid_correction']],
    ['an unknown severity', decision({ decision: 'corrected', comment: 'x', correctedStatement: 'y', correctedSeverity: 'urgent' }), ['invalid_correction']],
    ['a value of another section', { ...decision({ decision: 'corrected', comment: 'x', correctedValue: 'weak' }), target: proposal('classification') }, ['invalid_correction']],
    ['a correction on an acceptance', decision({ correctedStatement: 'y' }), ['invalid_correction']],
  ])('name the refusal of %s', (_, value, expected) => {
    expect(refusals(value)).toEqual(expected);
  });

  it('read a blank comment on an acceptance as none, and refuse a comment too long as an invalid request', () => {
    expect(decisionRequest.parse(decision({ comment: '  ' })).comment).toBeUndefined();
    const long = refusals(decision({ decision: 'rejected', comment: 'c'.repeat(501) }));
    expect(long).toHaveLength(1);
    expect(long).not.toContain('comment_required');
  });

  it('take a signature with the record hash, the meaning shown, the password and a six-digit code', () => {
    const sign = { expectedRecordSha256: 'a'.repeat(64), meaningCode: 'qa_review_reviewed', meaningVersion: 1, meaningLocale: 'es', declarationVersion: 1, password: 'correct horse battery', code: '123456' };
    expect(signRequest.safeParse(sign).success).toBe(true);
    expect(signRequest.safeParse({ ...sign, meaningCode: 'qa_review_signed' }).success).toBe(false);
    expect(signRequest.safeParse({ ...sign, meaningLocale: 'fr' }).success).toBe(false);
    expect(signRequest.safeParse({ ...sign, meaningVersion: 0 }).success).toBe(false);
    expect(signRequest.safeParse({ ...sign, meaningLocale: undefined }).success).toBe(false);
    expect(signRequest.safeParse({ ...sign, code: '12345' }).success).toBe(false);
    expect(signRequest.safeParse({ ...sign, expectedRecordSha256: 'A'.repeat(64) }).success).toBe(false);
    expect(signRequest.safeParse({ ...sign, password: '' }).success).toBe(false);
    expect(signRequest.safeParse({ ...sign, userId: ID }).success).toBe(false);
  });

  it('return with a reason', () => {
    expect(returnRequest.safeParse({ expectedSubmissionId: ID, reason: 'Correct the CAPA decision.' }).success).toBe(true);
    expect(returnRequest.safeParse({ expectedSubmissionId: ID, reason: ' ' }).success).toBe(false);
    expect(returnRequest.safeParse({ reason: 'Correct the CAPA decision.' }).success).toBe(false);
    expect(returnRequest.safeParse({ expectedSubmissionId: ID }).success).toBe(false);
  });
});