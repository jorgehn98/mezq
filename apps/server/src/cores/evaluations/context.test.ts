import { caseContentV1, ruleResult } from '@mezq/contracts/cases';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../../kernel/hash.ts';
import { createPseudonymizer, identityPseudonymizer, type Protector } from '../ai/index.ts';
import { requestBytes } from './prompt.ts';
import type { CorpusHit } from '../corpus/index.ts';
import type { SearchHit } from '../knowledge/index.ts';
import { buildContextIsolated, CONTEXT_PROCESS_LIMITS, planContextIsolated } from './context-isolated.ts';
import { buildContext, CONTEXT_LIMITS, CONTEXT_TOKEN_BUDGET, nearHits, planContext, REQUEST_BYTE_BUDGET, sentTexts, type ContextInput, type DocumentChunk, type DocumentSize, type LinkedDocument, type QueryHits } from './context.ts';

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
  pagesWithoutText: [],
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
  submittedOn: '2026-09-01',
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
    expect(ctx.caseFacts).toMatchObject({ submittedOn: '2026-09-01', header: { title: '@P001', language: 'es' }, event: { occurredOn: '2026-08-14', description: '@P002' }, product: { batches: [{ lot: '@P004', status: 'released' }] } });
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
    expect(ctx.omittedDocuments).toEqual([]);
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
    // The report takes 19 chunks of 4 000 tokens (and their delimiters); what is left holds 11 more.
    const room = CONTEXT_TOKEN_BUDGET - CONTEXT_LIMITS.instructionsTokens - CONTEXT_LIMITS.sopTokens - CONTEXT_LIMITS.corpusTokens - build().tokens.case;
    // Each chunk costs its block as sent: 4 000 tokens of text plus its delimiters.
    const perReport = build({ documents: [doc(1, 'deviation_report', [chunk(300, 0, 4_000)])] }).tokens.documents;
    const perHit = build({ documents: [doc(2, 'investigation_report', [chunk(100, 0, 4_000)])] }).tokens.documents;
    expect(Math.floor((room - 19 * perReport) / perHit)).toBe(11);
    const tight = build({ documents: [big, doc(1, 'deviation_report', Array.from({ length: 19 }, (_, i) => chunk(300 + i, i, 4_000)))], documentHits: [capa, event] });
    // Taken event, capa, event, capa…: 6 of event, 5 of capa.
    expect(tight.passages.filter((p) => p.sourceId === uuid(2)).map((p) => p.ordinal)).toEqual([0, 1, 2, 3, 4, 5, 30, 31, 32, 33, 34]);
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
    const longer: Protector = { forward: (t) => t.replaceAll('Acme', 'x'.repeat(60)) };
    expect(buildContext(input({ content: fits, pseudonymizer: longer }))).toEqual({ ok: false, code: 'case_too_large' });
  });

  it('separates documents that entered in part from those that did not enter at all', () => {
    const big = (n: number) => doc(n, 'evidence', Array.from({ length: 40 }, (_, i) => chunk(n * 1_000 + i, i, 4_000)));
    const ctx = build({ documents: [big(2), big(3)], documentHits: [{ queryId: 'event', hits: [hit(big(2).chunks[3]!, uuid(2), 0.5)] }] });
    expect(ctx.contextTruncated).toBe(true);
    expect(ctx.partialDocuments).toEqual([uuid(2)]);
    expect(ctx.omittedDocuments).toEqual([uuid(3)]);
  });

  it('cuts text of two bytes per character by bytes instead of failing whole', () => {
    // Greek: two UTF-8 bytes per letter. 40 chunks of 4 000 tokens (about 32 KB each, 1.3 MB in all)
    // cannot go whole: by tokens about 30 would enter (about 120k left), by bytes fewer, so the bytes
    // are what cuts the report.
    const greek = (n: number, ordinal: number): DocumentChunk => ({ ...chunk(n, ordinal, 4_000), content: text(4_000, 'ελληνικό') });
    const report = doc(1, 'deviation_report', Array.from({ length: 40 }, (_, i) => greek(i, i)));
    // Four queries of ten hits: 40 candidates, far more than the bytes hold.
    const hits = ['event', 'classification', 'root_cause', 'capa'].map((queryId, q) => ({ queryId, hits: report.chunks.slice(q * 10, q * 10 + 10).map((c, i) => hit(c, uuid(1), 1 - i / 100)) }));
    const ctx = build({ documents: [report], documentHits: hits });
    // What a chunk costs in the request, and what documents may take: the budget less the case, the
    // fixed part and the bytes reserved for SOPs (40 000) and corpus (48 000).
    const base = build().requestBytes;
    const perChunk = build({ documents: [doc(1, 'deviation_report', [greek(0, 0)])] }).requestBytes - base;
    const expected = Math.floor((REQUEST_BYTE_BUDGET - base - 40_000 - 48_000) / perChunk);
    expect(expected).toBeLessThan(40);
    // By tokens alone about 30 would enter.
    expect(Math.floor((CONTEXT_TOKEN_BUDGET - CONTEXT_LIMITS.instructionsTokens - CONTEXT_LIMITS.sopTokens - CONTEXT_LIMITS.corpusTokens - ctx.tokens.case) / 4_030)).toBeGreaterThan(expected);
    expect(ctx.partialDocuments).toEqual([uuid(1)]);
    expect(ctx.passages.filter((p) => p.kind === 'case_document')).toHaveLength(expected);
    expect(ctx.requestBytes).toBeLessThanOrEqual(REQUEST_BYTE_BUDGET);
  });
  it('numbers the linked documents by role and version, says how much of each entered, and labels their passages with the number', () => {
    const big = (n: number) => doc(n, 'evidence', Array.from({ length: 40 }, (_, i) => chunk(n * 1_000 + i, i, 4_000)));
    const report = doc(9, 'deviation_report', [chunk(1, 0)]);
    const lab: LinkedDocument = { ...doc(4, 'evidence', [chunk(2, 0)]), evidenceKind: 'laboratory_result' };
    const ctx = build({ documents: [big(3), lab, big(2), report], documentHits: [{ queryId: 'event', hits: [hit(big(3).chunks[0]!, uuid(3), 0.5)] }] });
    expect(ctx.documents.map((d) => [d.number, d.versionId, d.entered])).toEqual([
      [1, uuid(9), 'whole'],
      [2, uuid(2), 'omitted'],
      [3, uuid(3), 'partial'],
      [4, uuid(4), 'whole'],
    ]);
    const user = ctx.messages[1]!.content;
    expect(user).toContain(
      [
        'Documentos vinculados al expediente:',
        '- 1: deviation_report, entero',
        '- 2: evidence (batch_record), omitido (sin texto)',
        '- 3: evidence (batch_record), parcial (solo fragmentos)',
        '- 4: evidence (laboratory_result), entero',
        '',
      ].join('\n'),
    );
    for (const label of ['documento del expediente 1: deviation_report>>>', 'documento del expediente 3: evidence (batch_record)>>>', 'documento del expediente 4: evidence (laboratory_result)>>>']) expect(user).toContain(label);
  });

  it('never calls whole a document with pages without text, and asks the model not to claim what they lack', () => {
    const gaps = (d: LinkedDocument): LinkedDocument => ({ ...d, pagesWithoutText: [2] });
    const big = (n: number) => doc(n, 'evidence', Array.from({ length: 40 }, (_, i) => chunk(n * 1_000 + i, i, 4_000)));
    const documents = [gaps(doc(9, 'investigation_report', [chunk(1, 0)])), gaps(big(2)), gaps(big(3))];
    const documentHits = [{ queryId: 'event', hits: [hit(big(3).chunks[0]!, uuid(3), 0.5)] }];
    const ctx = build({ documents, documentHits });
    const [system, user] = ctx.messages.map((m) => m.content);
    expect(user).toContain(
      ['- 1: investigation_report, con páginas sin texto (recibes el resto)', '- 2: evidence (batch_record), omitido (sin texto)', '- 3: evidence (batch_record), parcial (solo fragmentos) y con páginas sin texto', ''].join('\n'),
    );
    expect(system).toContain('ni que un documento parcial, omitido o con páginas sin texto no contiene algo');
    const en = build({ content: { ...content, header: { ...content.header, language: 'en' } }, documents, documentHits }).messages.map((m) => m.content);
    expect(en[1]).toContain('- 1: investigation_report, with pages without text (you receive the rest)\n');
    expect(en[0]).toContain('nor that a partial document, an omitted one or one with pages without text does not contain something');
  });

  it('reserves the list of linked documents: two hundred of them still fit the budget', () => {
    const many = Array.from({ length: 200 }, (_, n) => doc(n, 'evidence', [chunk(5_000 + n, 0, 1_000)]));
    const ctx = build({ documents: many });
    expect(ctx.documents).toHaveLength(200);
    expect(ctx.omittedDocuments.length).toBeGreaterThan(50);
    // The list counts as documents, and with it they stay within what documents may take, filled to the brim.
    const list = ctx.messages[1]!.content.split('\n').filter((l) => /^- \d+: evidence/.test(l)).join('\n');
    const passages = ctx.passages.filter((p) => p.kind === 'case_document').reduce((n, p) => n + p.tokens, 0);
    const room = CONTEXT_TOKEN_BUDGET - CONTEXT_LIMITS.instructionsTokens - CONTEXT_LIMITS.sopTokens - CONTEXT_LIMITS.corpusTokens - ctx.tokens.case;
    expect(ctx.tokens.documents).toBeGreaterThanOrEqual(passages + Math.ceil(list.length / 4));
    expect(ctx.tokens.documents).toBeLessThanOrEqual(room);
    expect(ctx.tokens.documents).toBeGreaterThan(room - 1_100);
  });

  it('gives the same context in its child process as here (context-isolated.ts)', async () => {
    const terms = ['Acme Pharma', 'texto'];
    const report = doc(1, 'deviation_report', [{ ...chunk(1, 0), content: 'Informe de Acme' }, { ...chunk(2, 1), content: 'Pharma sobre la cámara.' }]);
    const documents = [report, doc(2, 'evidence', Array.from({ length: 40 }, (_, i) => chunk(100 + i, i, 4_000)))];
    const isolated = await buildContextIsolated({ content, submittedOn: '2026-09-01', ruleResults: [failedRule], documents, documentHits: [], sopHits: [], corpusHits: [], terms });
    expect(isolated).toEqual(buildContext(input({ documents, pseudonymizer: createPseudonymizer(terms) })));
    expect(isolated).toMatchObject({ ok: true, context: { omittedDocuments: [uuid(2)] } });
    const plan = await planContextIsolated({ content, submittedOn: '2026-09-01', ruleResults: [failedRule], documents, terms });
    expect(plan).toMatchObject({ ok: true, notWhole: [uuid(2)], sizes: { [uuid(1)]: { chunks: 2 }, [uuid(2)]: { chunks: 40 } } });
  });

  it('is the same built from sizes measured a few documents at a time, with only the chunks near the hits of those that do not fit', () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    const terms = ['Laboratorios Pérez', 'Pérez Hermanos S.A.', 'García López', 'Ana García', 'a'.repeat(200)];
    const p = createPseudonymizer(terms);
    const words = ['Laboratorios', 'Pérez', 'Hermanos', 'S.A.', 'Ana', 'García', 'López', 'lote', 'cabezal', 'a'.repeat(100), 'a'.repeat(200)];
    let truncated = 0;
    for (let round = 0; round < 10; round++) {
      let n = 0;
      const documents = Array.from({ length: 4 + random(6) }, (_, i) =>
        doc(i + 1, (['deviation_report', 'investigation_report', 'sop', 'evidence', 'evidence'] as const)[random(5)] as LinkedDocument['role'], Array.from({ length: 1 + random(500) }, (_, ordinal) => {
          let written = '';
          for (const size = random(4) === 0 ? 5 : 1_900; written.length < size; ) written += `${words[random(words.length)]} `;
          return { ...chunk(round * 100_000 + ++n, ordinal), content: written.trim().slice(0, 2_000) };
        })),
      );
      const hits = documents.flatMap((d) => d.chunks.filter(() => random(20) === 0).map((c) => hit(c, d.versionId, random(1_000) / 1_000)));
      const documentHits = ['event', 'capa'].map((queryId, i) => ({ queryId, hits: hits.filter((_, k) => k % 2 === i).sort((a, b) => b.score - a.score || (a.chunkId < b.chunkId ? -1 : 1)).slice(0, 10) }));
      const plain = input({ documents, pseudonymizer: p });
      const sizes = new Map<string, DocumentSize>();
      let notWhole: string[] = [];
      for (const now of documents) {
        const plan = planContext({ ...plain, documents: documents.map((d) => (d === now ? d : { ...d, chunks: [], size: sizes.get(d.versionId) ?? { tokens: 0, bytes: 0, chunks: 0 } })) });
        if (!plan.ok) throw new Error(plan.code);
        for (const [id, size] of Object.entries(plan.sizes)) sizes.set(id, size);
        notWhole = plan.notWhole;
      }
      const wanted = new Set(documentHits.flatMap((q) => q.hits.map((h) => h.chunkId)));
      const parts = documents.map((d) => ({ ...d, size: sizes.get(d.versionId), chunks: notWhole.includes(d.versionId) ? nearHits(d.chunks, wanted) : d.chunks }));
      const whole = buildContext(input({ documents, documentHits, pseudonymizer: p }));
      expect(buildContext(input({ documents: parts, documentHits, pseudonymizer: p }))).toEqual(whole);
      if (!whole.ok) throw new Error(whole.code);
      expect(notWhole).toEqual(whole.context.contextTruncated ? expect.arrayContaining([...whole.context.partialDocuments, ...whole.context.omittedDocuments]) : []);
      if (whole.context.partialDocuments.length > 0) truncated++;
      expect(parts.reduce((k, d) => k + d.chunks.length, 0)).toBeLessThanOrEqual(documents.reduce((k, d) => k + d.chunks.length, 0));
    }
    expect(truncated).toBeGreaterThan(5);
  });

  it('takes the longest document within its process, and one that crashes it ends as unavailable, never the server', async () => {
    const longest = doc(1, 'evidence', Array.from({ length: 2_500 }, (_, i) => ({ ...chunk(i, i), content: `${'Acme ñandú € '.repeat(160)}`.slice(0, 2_000) })));
    const plan = { content, submittedOn: null, ruleResults: [], documents: [longest], terms: ['Acme'] };
    expect(await planContextIsolated(plan)).toMatchObject({ ok: true, notWhole: [uuid(1)] });
    expect(await planContextIsolated(plan, undefined, { ...CONTEXT_PROCESS_LIMITS, memoryMb: 24 })).toEqual({ ok: false, code: 'unavailable' });
  }, 60_000);

  it('measures the request it builds: the serialized messages and the wrapper', () => {
    const ctx = build({ documents: [doc(1, 'deviation_report', [chunk(1, 0), chunk(2, 1)])] });
    expect(ctx.requestBytes).toBe(requestBytes(ctx.messages));
    expect(ctx.messages.map((m) => m.role)).toEqual(['system', 'user']);
  });

  it('fails with context_too_large when the case alone, as sent, passes the ceiling in bytes', () => {
    // Each letter sent as a control character: one character, six bytes once escaped in JSON.
    const escaped: Protector = { forward: (t) => t.replace(/[a-z]/g, '\u0001') };
    // About 35k tokens of case: under the 40k cap; about 760 KB once sent.
    const words = (n: number) => 'abcdefghi '.repeat(n);
    const big = caseContentV1.parse({ header: { language: 'es' }, event: { description: words(2_000) }, investigation: { rootCauseStatement: words(2_000) }, capa: { actions: Array.from({ length: 25 }, () => ({ description: words(400) })) } });
    expect(buildContext(input({ content: big })).ok).toBe(true);
    expect(buildContext(input({ content: big, pseudonymizer: escaped }))).toEqual({ ok: false, code: 'context_too_large' });
  });

  it('masks a term cut between two consecutive chunks, in both pieces, and never sends it in clear', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    const report = doc(1, 'deviation_report', [
      { ...chunk(1, 0), content: 'El informe del proveedor Acme' },
      { ...chunk(2, 1), content: 'Pharma confirma la excursión de temperatura.' },
    ]);
    const sopA = { ...hit(chunk(3, 4), uuid(7), 0.03), content: 'Aprobado por Acme' };
    const sopB = { ...hit(chunk(4, 5), uuid(7), 0.02), content: 'Pharma, director técnico.' };
    const ctx = build({ documents: [report], sopHits: [{ queryId: 'event', hits: [sopB, sopA] }], pseudonymizer: p });
    const sent = (chunkId: string) => ctx.passages.find((x) => x.chunkId === chunkId)!.sent;
    expect(sent(uuid(10_001))).toBe('El informe del proveedor [[TERM-001]]');
    expect(sent(uuid(10_002))).toBe('[[TERM-001]] confirma la excursión de temperatura.');
    expect(sent(uuid(10_003))).toBe('Aprobado por [[TERM-001]]');
    expect(sent(uuid(10_004))).toBe('[[TERM-001]], director técnico.');
    // The stored copy stays in clear; nothing of the term reaches the messages.
    expect(ctx.passages.find((x) => x.chunkId === uuid(10_001))!.content).toBe('El informe del proveedor Acme');
    const all = ctx.messages.map((m) => m.content).join('\n');
    expect(all).not.toMatch(/Acme|Pharma/);
  });
  it('restores only terms that reached the model: not those of an omitted document or a discarded hit', () => {
    // Marker order: Acme Pharma (001), Gamma Corp (002), Beta Labs (003).
    const terms = ['Acme Pharma', 'Beta Labs', 'Gamma Corp'];
    const p = createPseudonymizer(terms);
    const withAcme = caseContentV1.parse({ header: { language: 'es', title: 'Excursión comunicada por Acme Pharma' } });
    // Too large to go whole and with no hits: omitted, though its text went through forward.
    const omitted = doc(9, 'evidence', Array.from({ length: 40 }, (_, i) => ({ ...chunk(9_000 + i, i, 4_000), content: `${text(3_990)} Beta Labs` })));
    // Thirty SOP hits for twenty places: the last of each query is discarded, Gamma Corp's among them.
    const sop = ['event', 'classification', 'capa'].map((queryId, q) => ({
      queryId,
      hits: Array.from({ length: 10 }, (_, i) => ({ ...hit(chunk(700 + q * 10 + i, i, 50), uuid(70 + q), 1 - i / 100), content: q === 0 && i === 9 ? 'Firmado por Gamma Corp.' : `SOP ${q} paso ${i}.` })),
    }));
    const ctx = build({ content: withAcme, documents: [omitted], sopHits: sop, pseudonymizer: p });
    expect(ctx.omittedDocuments).toEqual([uuid(9)]);
    expect(ctx.passages.filter((x) => x.kind === 'sop')).toHaveLength(20);
    expect(ctx.passages.some((x) => x.content.includes('Gamma'))).toBe(false);

    const restorer = p.restorer(sentTexts(ctx));
    expect([...restorer.restorable]).toEqual([0]);
    expect(restorer.reverse('[[TERM-001]], [[TERM-002]] y [[TERM-003]]')).toBe('Acme Pharma, [[TERM-002]] y [[TERM-003]]');
    expect(restorer.unknownMarkers()).toBe(2);

    // A restorer built from scratch, as T22 will (another step, lease or rerun), from what the snapshot keeps.
    const stored = JSON.parse(JSON.stringify({ factsText: ctx.factsText, rulesText: ctx.rulesText, passages: ctx.passages })) as typeof ctx;
    const again = createPseudonymizer([...terms].reverse()).restorer(sentTexts(stored));
    expect(again.reverse('[[TERM-001]], [[TERM-002]] y [[TERM-003]]')).toBe(restorer.reverse('[[TERM-001]], [[TERM-002]] y [[TERM-003]]'));
  });});