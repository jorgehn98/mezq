import { caseContentV1, ruleResult } from '@mezq/contracts/cases';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../../kernel/hash.ts';
import { identityPseudonymizer, type Pseudonymizer } from '../ai/index.ts';
import type { CorpusHit } from '../corpus/index.ts';
import type { SearchHit } from '../knowledge/index.ts';
import { buildContext, CONTEXT_LIMITS, CONTEXT_TOKEN_BUDGET, MAX_REQUEST_BYTES, type ContextInput, type DocumentChunk, type LinkedDocument, type QueryHits } from './context.ts';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** A chunk of about `tokens` estimated tokens (4 characters each), overhead aside. */
const text = (tokens: number, word = 'texto') => `${word} `.repeat(Math.ceil((tokens * 4) / (word.length + 1))).slice(0, tokens * 4);
const chunk = (n: number, ordinal: number, tokens = 100): DocumentChunk => ({
  chunkId: uuid(10_000 + n),
  ordinal,
  content: text(tokens),
  sectionPath: ['1 Alcance'],
  pageStart: 1,
  pageEnd: 1,
  pageLabelStart: '1',
  pageLabelEnd: '1',
  paragraphStart: null,
  paragraphEnd: null,
  charStart: 0,
  charEnd: tokens * 4,
});
const doc = (n: number, role: LinkedDocument['role'], chunks: DocumentChunk[]): LinkedDocument => ({
  versionId: uuid(n),
  documentId: uuid(500 + n),
  role,
  evidenceKind: role === 'evidence' ? 'batch_record' : null,
  chunks,
});
const hit = (c: DocumentChunk, sourceId: string, score: number): SearchHit => ({ ...c, sourceKind: 'document', sourceId, score, textRank: 1, vectorRank: 2 });
const corpusHit = (n: number, score: number, state: CorpusHit['state'] = 'current', tokens = 100): CorpusHit => ({
  ...hit(chunk(n, n, tokens), uuid(900), score),
  sourceKind: 'corpus',
  sourceCode: 'EU-GMP-1',
  sourceTitle: 'EU GMP Part I Chapter 1',
  edition: '2013',
  language: 'en',
  state,
  licence: 'public',
  attribution: 'European Commission',
});

const content = caseContentV1.parse({
  header: { language: 'es', title: 'Excursión de temperatura en la cámara 2' },
  event: { occurredOn: '2026-08-14', description: 'La cámara 2 superó los 8 °C durante tres horas.', immediateActions: [{ description: 'Se trasladan los lotes.', takenOn: '2026-08-14' }] },
  product: { batches: [{ lot: 'PF210-26-117', status: 'released' }] },
  classification: { proposed: 'major' },
});
const failedRule = ruleResult.parse({ ruleId: 'market_action', outcome: 'failed', blocking: false, severity: 'high', findingType: 'gap', target: 'product.batches[0].status', messageKey: 'cases.rules.market_action.failed', params: { status: 'released' } });
const input = (over: Partial<ContextInput> = {}): ContextInput => ({
  content,
  ruleResults: [failedRule],
  documents: [],
  documentHits: [],
  sopHits: [],
  corpusHits: [],
  pseudonymizer: identityPseudonymizer,
  ...over,
});
const build = (over: Partial<ContextInput> = {}) => {
  const result = buildContext(input(over));
  if (!result.ok) throw new Error(result.code);
  return result.context;
};

describe('buildContext', () => {
  it('takes everything when it fits: the case field by field, documents whole, SOPs and corpus by search', () => {
    const report = doc(1, 'deviation_report', [chunk(1, 0), chunk(2, 1)]);
    const sop = hit(chunk(3, 0), uuid(2), 0.03);
    const ctx = build({ documents: [report], sopHits: [{ queryId: 'event', hits: [sop] }], corpusHits: [{ queryId: 'event', hits: [corpusHit(4, 0.02)] }] });
    expect(ctx.passages.map((p) => [p.handle, p.kind, p.path ?? p.chunkId])).toEqual([
      ['P001', 'case_field', 'header.title'],
      ['P002', 'case_field', 'event.description'],
      ['P003', 'case_field', 'event.immediateActions[0].description'],
      ['P004', 'case_field', 'product.batches[0].lot'],
      ['P005', 'case_document', uuid(10_001)],
      ['P006', 'case_document', uuid(10_002)],
      ['P007', 'sop', uuid(10_003)],
      ['P008', 'corpus', uuid(10_004)],
    ]);
    expect(ctx.passages[4]).toMatchObject({ role: 'deviation_report', sourceId: uuid(1), provenance: [{ source: 'full_document' }], pageLabelStart: '1' });
    expect(ctx.passages[7]!.corpus).toMatchObject({ sourceCode: 'EU-GMP-1', state: 'current', attribution: 'European Commission' });
    expect(ctx.contextTruncated).toBe(false);
    expect(ctx.partialDocuments).toEqual([]);
    expect(ctx.failedRules).toEqual([failedRule]);
    // Dates and values stay in the facts; text fields point at their passages.
    expect(ctx.caseFacts).toMatchObject({ header: { title: '@P001', language: 'es' }, event: { occurredOn: '2026-08-14', description: '@P002' }, product: { batches: [{ lot: '@P004', status: 'released' }] } });
    expect(ctx.tokens.total).toBe(ctx.tokens.instructions + ctx.tokens.case + ctx.tokens.documents + ctx.tokens.sop + ctx.tokens.corpus);
  });

  it('sends a document that does not fit through search, marks the context truncated and keeps the others whole', () => {
    // What linked documents may take: the budget less instructions, the case, SOPs and corpus.
    const room = CONTEXT_TOKEN_BUDGET - CONTEXT_LIMITS.instructionsTokens - CONTEXT_LIMITS.sopTokens - CONTEXT_LIMITS.corpusTokens - build().tokens.case;
    const big = doc(2, 'investigation_report', Array.from({ length: 40 }, (_, i) => chunk(100 + i, i, 4_000)));
    const small = doc(3, 'evidence', [chunk(200, 0)]);
    const report = doc(1, 'deviation_report', [chunk(1, 0)]);
    const hits: QueryHits<SearchHit>[] = [
      { queryId: 'event', hits: [hit(big.chunks[5]!, uuid(2), 0.03), hit(big.chunks[6]!, uuid(2), 0.02), hit(small.chunks[0]!, uuid(3), 0.01)] },
      { queryId: 'capa', hits: [hit(big.chunks[9]!, uuid(2), 0.03)] },
    ];
    const ctx = build({ documents: [big, small, report], documentHits: hits });
    expect(40 * 4_000).toBeGreaterThan(room);
    expect(ctx.contextTruncated).toBe(true);
    expect(ctx.partialDocuments).toEqual([uuid(2)]);
    const fromBig = ctx.passages.filter((p) => p.sourceId === uuid(2));
    expect(fromBig.map((p) => p.ordinal)).toEqual([5, 6, 9]);
    expect(fromBig[0]!.provenance).toEqual([{ source: 'search', queryId: 'event', textRank: 1, vectorRank: 2, score: 0.03 }]);
    // The small evidence went whole after the report that did not fit; its hit adds nothing.
    expect(ctx.passages.find((p) => p.sourceId === uuid(3))!.provenance).toEqual([{ source: 'full_document' }]);
    expect(ctx.tokens.total).toBeLessThanOrEqual(CONTEXT_TOKEN_BUDGET);
  });

  it('fills a partial document up to the budget, queries taking turns', () => {
    const big = doc(2, 'investigation_report', Array.from({ length: 60 }, (_, i) => chunk(100 + i, i, 4_000)));
    const event = { queryId: 'event', hits: big.chunks.slice(0, 10).map((c, i) => hit(c, uuid(2), 1 - i / 100)) };
    const capa = { queryId: 'capa', hits: big.chunks.slice(30, 40).map((c, i) => hit(c, uuid(2), 1 - i / 100)) };
    const ctx = build({ documents: [big], documentHits: [capa, event] });
    const ordinals = ctx.passages.filter((p) => p.kind === 'case_document').map((p) => p.ordinal);
    // About 30 chunks of 4 000 tokens fit, so all 10 + 10 hits enter.
    expect(ordinals).toEqual([...Array.from({ length: 10 }, (_, i) => i), ...Array.from({ length: 10 }, (_, i) => 30 + i)]);
    // The report takes 19 chunks of 4 000 tokens (and their delimiters); what is left holds 10 more.
    const room = CONTEXT_TOKEN_BUDGET - CONTEXT_LIMITS.instructionsTokens - CONTEXT_LIMITS.sopTokens - CONTEXT_LIMITS.corpusTokens - build().tokens.case;
    const perChunk = 4_000 + CONTEXT_LIMITS.passageOverheadTokens;
    expect(Math.floor((room - 19 * perChunk) / perChunk)).toBe(10);
    const tight = build({ documents: [big, doc(1, 'deviation_report', Array.from({ length: 19 }, (_, i) => chunk(300 + i, i, 4_000)))], documentHits: [capa, event] });
    // Taken event, capa, event, capa… : 5 each.
    expect(tight.passages.filter((p) => p.sourceId === uuid(2)).map((p) => p.ordinal)).toEqual([0, 1, 2, 3, 4, 30, 31, 32, 33, 34]);
    expect(tight.tokens.total).toBeLessThanOrEqual(CONTEXT_TOKEN_BUDGET);
  });

  it('caps SOPs at 20 passages and 10k tokens and the corpus at 24 and 12k, current items only', () => {
    const sops = (tokens: number) => [{ queryId: 'event', hits: Array.from({ length: 10 }, (_, i) => hit(chunk(400 + i, i, tokens), uuid(40), 1 - i / 100)) },
      { queryId: 'capa', hits: Array.from({ length: 10 }, (_, i) => hit(chunk(420 + i, i, tokens), uuid(41), 1 - i / 100)) },
      { queryId: 'classification', hits: Array.from({ length: 10 }, (_, i) => hit(chunk(440 + i, i, tokens), uuid(42), 1 - i / 100)) }];
    const many = build({ sopHits: sops(50) });
    expect(many.passages.filter((p) => p.kind === 'sop')).toHaveLength(20);
    const heavy = build({ sopHits: sops(1_000) });
    expect(heavy.tokens.sop).toBeLessThanOrEqual(10_000);
    expect(heavy.passages.filter((p) => p.kind === 'sop')).toHaveLength(9);

    const corpus = (state: CorpusHit['state'], from: number) => Array.from({ length: 10 }, (_, i) => corpusHit(from + i, 1 - i / 100, state));
    const ctx = build({
      corpusHits: [
        { queryId: 'event', hits: [...corpus('current', 600), ...corpus('superseded', 700)] },
        { queryId: 'capa', hits: [...corpus('draft', 800), ...corpus('current', 610)] },
        { queryId: 'market', hits: [...corpus('adopted_future', 900), ...corpus('current', 620)] },
      ],
    });
    const fromCorpus = ctx.passages.filter((p) => p.kind === 'corpus');
    expect(fromCorpus).toHaveLength(24);
    expect(fromCorpus.every((p) => p.corpus?.state === 'current')).toBe(true);
    const heavyCorpus = build({ corpusHits: [{ queryId: 'event', hits: Array.from({ length: 10 }, (_, i) => corpusHit(650 + i, 1 - i / 100, 'current', 3_000)) }] });
    expect(heavyCorpus.tokens.corpus).toBeLessThanOrEqual(12_000);
    expect(heavyCorpus.passages.filter((p) => p.kind === 'corpus')).toHaveLength(3);
  });

  it('keeps one passage per chunk with every provenance, and leaves linked SOPs out of the SOP search', () => {
    const linkedSop = doc(5, 'sop', [chunk(50, 0)]);
    const shared = hit(chunk(60, 3), uuid(6), 0.02);
    const ctx = build({
      documents: [linkedSop],
      sopHits: [
        { queryId: 'event', hits: [shared, hit(linkedSop.chunks[0]!, uuid(5), 0.05)] },
        { queryId: 'capa', hits: [{ ...shared, score: 0.01, textRank: null }] },
      ],
    });
    const sop = ctx.passages.filter((p) => p.kind === 'sop');
    expect(sop).toHaveLength(1);
    expect(sop[0]!.provenance).toEqual([
      { source: 'search', queryId: 'event', textRank: 1, vectorRank: 2, score: 0.02 },
      { source: 'search', queryId: 'capa', textRank: null, vectorRank: 2, score: 0.01 },
    ]);
    expect(ctx.passages.filter((p) => p.chunkId === uuid(10_050))).toEqual([expect.objectContaining({ kind: 'case_document', role: 'sop', provenance: [{ source: 'full_document' }] })]);
  });

  it('gives the same handles whatever the order of documents, chunks, queries and hits', () => {
    const a = doc(1, 'deviation_report', [chunk(1, 0), chunk(2, 1)]);
    const b = doc(2, 'evidence', [chunk(3, 0)]);
    const c = doc(3, 'evidence', [chunk(4, 0, 300)]);
    const sop = [{ queryId: 'event', hits: [hit(chunk(5, 2), uuid(7), 0.03), hit(chunk(6, 0), uuid(8), 0.02)] }, { queryId: 'capa', hits: [hit(chunk(7, 1), uuid(7), 0.01)] }];
    const one = build({ documents: [a, b, c], sopHits: sop });
    const two = build({
      documents: [c, { ...a, chunks: [...a.chunks].reverse() }, b],
      sopHits: [{ ...sop[1]! }, { ...sop[0]!, hits: [...sop[0]!.hits].reverse() }],
    });
    const view = (ctx: typeof one) => ctx.passages.map((p) => [p.handle, p.chunkId ?? p.path]);
    expect(view(two)).toEqual(view(one));
    // The content's keys in another order (read back from JSONB) change nothing either.
    const sorted = build({ content: JSON.parse(canonicalJson(content)) as typeof content, documents: [a, b, c], sopHits: sop });
    expect(view(sorted)).toEqual(view(one));
    expect(canonicalJson(sorted.caseFacts)).toBe(canonicalJson(one.caseFacts));
    // Evidence from smallest to largest is the fill order; handles go by kind, source and ordinal.
    expect(one.passages.filter((p) => p.kind === 'sop').map((p) => [p.sourceId, p.ordinal])).toEqual([[uuid(7), 1], [uuid(7), 2], [uuid(8), 0]]);
  });

  it('refuses a case above 40k tokens', () => {
    const long = (n: number) => 'x'.repeat(20_000).slice(0, n);
    const big = caseContentV1.parse({ header: { language: 'es' }, event: { description: long(20_000) }, investigation: { rootCauseStatement: long(20_000) }, capa: { actions: Array.from({ length: 31 }, () => ({ description: long(4_000) })) } });
    expect(buildContext(input({ content: big }))).toEqual({ ok: false, code: 'case_too_large' });
    const fits = caseContentV1.parse({ header: { language: 'es' }, event: { description: long(20_000) }, investigation: { rootCauseStatement: long(20_000) }, capa: { actions: Array.from({ length: 20 }, () => ({ description: long(4_000) })) } });
    expect(buildContext(input({ content: fits })).ok).toBe(true);
  });

  it('measures the pseudonymized case: a pseudonymizer that lengthens it can make it too large', () => {
    const fits = caseContentV1.parse({ header: { language: 'es' }, event: { description: 'Acme '.repeat(3_000) }, investigation: { rootCauseStatement: 'Acme '.repeat(3_000) } });
    expect(buildContext(input({ content: fits })).ok).toBe(true);
    const longer: Pseudonymizer = { forward: (t) => t.replaceAll('Acme', 'x'.repeat(60)), reverse: (t) => t };
    expect(buildContext(input({ content: fits, pseudonymizer: longer }))).toEqual({ ok: false, code: 'case_too_large' });
  });

  it('refuses a body above MAX_REQUEST_BYTES when pseudonymized text grows in bytes, not characters', () => {
    const report = doc(1, 'deviation_report', Array.from({ length: 50 }, (_, i) => chunk(i, i, 2_000)));
    expect(build({ documents: [report] }).requestBytes).toBeLessThan(MAX_REQUEST_BYTES);
    // Same length in UTF-16, three bytes each in UTF-8: the token budget holds, the body does not.
    const euro: Pseudonymizer = { forward: (t) => t.replace(/[a-z]/g, '€'), reverse: (t) => t };
    expect(buildContext(input({ documents: [report], pseudonymizer: euro }))).toEqual({ ok: false, code: 'context_too_large' });
  });
});