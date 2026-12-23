import type { Locale } from '@mezq/contracts';
import type { CaseContentV1, CaseDocumentRole, EvidenceKind, RuleResult } from '@mezq/contracts/cases';
import type { PassageKind } from '@mezq/contracts/evaluations';
import { canonicalJson } from '../../kernel/hash.ts';
import { forwardSequence, type Message, type Protector } from '../ai/index.ts';
import type { CorpusHit } from '../corpus/index.ts';
import type { SearchHit } from '../knowledge/index.ts';
import { buildMessages, byVersion, documentLines, PASSAGE_SEPARATOR, passageBlock, promptDocuments, requestBytes, ROLE_ORDER, ruleLines, type BlockPassage, type PromptDocument } from './prompt.ts';
import { QUERY_DIMENSIONS } from './queries.ts';

/** Tokens are estimated at 4 characters each, as KNW-D4, over the text the model receives (pseudonymized). */
export const CHARS_PER_TOKEN = 4;
/** The estimated input of one evaluation (owner, 2026-12-18): 600 000 characters. */
export const CONTEXT_TOKEN_BUDGET = 150_000;
/** The hard ceiling of the request body; above it the evaluation fails with context_too_large. */
export const MAX_REQUEST_BYTES = 720_000;
/** What the builder fills up to: MAX_REQUEST_BYTES less a 10 % margin (stage E4). */
export const REQUEST_BYTE_BUDGET = Math.floor(MAX_REQUEST_BYTES * 0.9);

/** How the budget is shared (stage E4, «Presupuesto de contexto y coste»). Linked documents take what the others leave. */
export const CONTEXT_LIMITS = {
  /** Instructions, the output schema and the request wrapper: fixed. prompt.test.ts checks the real ones fit. */
  instructionsTokens: 6_000,
  /** The case's content and its failed rules always go whole; above this the evaluation fails with case_too_large. */
  caseTokens: 40_000,
  /** SOPs and corpus also hold at most their tokens in bytes (one byte per character), reserved before documents fill. */
  sopPassages: 20,
  sopTokens: 10_000,
  corpusPassages: 24,
  corpusTokens: 12_000,
  /** Hits per query taken from each search. */
  hitsPerQuery: 10,
  /** Handles run from P001 to P999. */
  maxPassages: 999,
} as const;

/** A chunk of a linked document, in order, with its anchors (knowledge.chunksOf, T21). */
export type DocumentChunk = Pick<
  SearchHit,
  'chunkId' | 'ordinal' | 'content' | 'sectionPath' | 'pageStart' | 'pageEnd' | 'pageLabelStart' | 'pageLabelEnd' | 'paragraphStart' | 'paragraphEnd' | 'charStart' | 'charEnd'
>;

/**
 * A document version linked to the revision, with its chunks and the PDF pages none of them comes from,
 * having no text. With `size`, measured before (planContext), a document that does not go whole needs
 * only the chunks near its hits (nearHits): the rest of its text changes nothing.
 */
export type LinkedDocument = { versionId: string; documentId: string; role: CaseDocumentRole; evidenceKind: EvidenceKind | null; pagesWithoutText: readonly number[]; chunks: readonly DocumentChunk[]; size?: DocumentSize | undefined };

/** What a linked document takes in the request if it goes whole, as sent. */
export type DocumentSize = { tokens: number; bytes: number; chunks: number };

/** A term has 200 characters at most, so what is this far from a chunk is in no term that reaches it. */
const NEAR_CHARS = 4_000;
/**
 * The chunks of a document that decide how its hits are sent: the hits and, on each side, the chunks
 * up to NEAR_CHARS away, for the terms a boundary cuts. In order.
 */
export function nearHits<C extends Pick<DocumentChunk, 'chunkId' | 'ordinal' | 'content'>>(chunks: readonly C[], hits: ReadonlySet<string>): C[] {
  const ordered = [...chunks].sort((a, b) => a.ordinal - b.ordinal);
  const near = new Set<C>();
  ordered.forEach((chunk, at) => {
    if (!hits.has(chunk.chunkId)) return;
    near.add(chunk);
    for (const step of [-1, 1]) {
      let chars = 0;
      for (let i = at + step; chars < NEAR_CHARS && ordered[i]; i += step) {
        near.add(ordered[i] as C);
        chars += (ordered[i] as C).content.length;
      }
    }
  });
  return ordered.filter((c) => near.has(c));
}

/** The hits of one query, in the order search returned them. */
export type QueryHits<H> = { queryId: string; hits: readonly H[] };

export type ContextInput = {
  content: CaseContentV1;
  /** The calendar day the case was submitted (Europe/Brussels), sent as the fact `submittedOn`: what is overdue or in the future is judged by it. */
  submittedOn: string | null;
  /** The submission's rule run; only failed results enter the prompt. */
  ruleResults: readonly RuleResult[];
  documents: readonly LinkedDocument[];
  /** Search within the linked documents; only hits of documents that do not fit whole are used. */
  documentHits: readonly QueryHits<SearchHit>[];
  /** Search within the current SOPs; hits of a linked document are left out. */
  sopHits: readonly QueryHits<SearchHit>[];
  /** Search within the active corpus release; only `current` items are used. */
  corpusHits: readonly QueryHits<CorpusHit>[];
  pseudonymizer: Protector;
};

/** Why a passage is in the context: a whole linked document, or a query that found it (all of them, after deduplication). */
export type Provenance =
  | { source: 'full_document' }
  | { source: 'search'; queryId: string; textRank: number | null; vectorRank: number | null; score: number };

export type ContextPassage = {
  /** What the model sees and cites: P001, P002… */
  handle: string;
  kind: PassageKind;
  /** A case field's content path (`capa.actions[1].description`). */
  path: string | null;
  role: CaseDocumentRole | null;
  /** The document version, SOP version or corpus source version. */
  sourceId: string | null;
  chunkId: string | null;
  /** The chunk's ordinal; for a case field, its place in the content. */
  ordinal: number;
  /** As stored, in clear: the snapshot copies it and the web shows it. */
  content: string;
  /**
   * What the model receives for it: `content` pseudonymized, with a term cut by the boundary with
   * the next or previous chunk of its source masked too. Verification compares against it, so the
   * snapshot keeps it (T22).
   */
  sent: string;
  sectionPath: string[];
  pageStart: number | null;
  pageEnd: number | null;
  pageLabelStart: string | null;
  pageLabelEnd: string | null;
  paragraphStart: number | null;
  paragraphEnd: number | null;
  charStart: number | null;
  charEnd: number | null;
  corpus: Pick<CorpusHit, 'sourceCode' | 'sourceTitle' | 'edition' | 'language' | 'state' | 'licence' | 'attribution'> | null;
  provenance: Provenance[];
  /** Estimated over its block as sent: delimiters and pseudonymized text. */
  tokens: number;
};

export type Context = {
  language: Locale;
  passages: ContextPassage[];
  /**
   * The case's content in clear with each text field replaced by the handle of its passage
   * (`@P003`): the dates, values and structure the model reads besides the citable text, and the
   * day it was submitted (`submittedOn`).
   */
  caseFacts: unknown;
  /** caseFacts as sent: canonical JSON (the order of keys never changes the request), every value but the handles pseudonymized. */
  factsText: string;
  failedRules: RuleResult[];
  /** The failed rules as sent: one line each, pseudonymized; empty with none. */
  rulesText: string;
  /** The two messages, ready for ai.complete(): only the data in them is pseudonymized (EVL-D7). */
  messages: Message[];
  /** Some linked document did not go whole: partial or omitted. */
  contextTruncated: boolean;
  /** Linked versions that entered only through some of their chunks, found by search; in fill order. */
  partialDocuments: string[];
  /** Linked versions that did not fit whole and none of whose chunks entered; in fill order. */
  omittedDocuments: string[];
  /** Every linked document as the messages list it, with its number and how much of it entered. */
  documents: PromptDocument[];
  tokens: { instructions: number; case: number; documents: number; sop: number; corpus: number; total: number };
  /** The request body's size: the serialized messages plus the gateway's wrapper (prompt.ts). */
  requestBytes: number;
};

export type ContextResult = { ok: true; context: Context } | { ok: false; code: 'case_too_large' | 'context_too_large' };

/**
 * The data texts the model received: the facts, the rules and each selected passage's `sent`. A
 * restorer is built from them (`createPseudonymizer(terms).restorer(sentTexts(context))`), so only a
 * term that reached the model is given back. The templates are left out: they name `[[TERM-001]]` as
 * an example. A run rebuilds them from the snapshot (EVL-D7, EVL-D8).
 */
export function sentTexts(context: Pick<Context, 'factsText' | 'rulesText'> & { passages: readonly Pick<ContextPassage, 'sent'>[] }): string[] {
  return [context.factsText, context.rulesText, ...context.passages.map((p) => p.sent)];
}

const KIND_ORDER: Record<PassageKind, number> = { case_field: 0, case_document: 1, sop: 2, corpus: 3 };

const tokensOf = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN);
/** Bytes of `text` inside the JSON body: UTF-8 of its escaped form, quotes left out. */
const jsonBytes = (text: string) => Buffer.byteLength(JSON.stringify(text), 'utf8') - 2;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const HANDLE_REF = /^@P\d{3}$/;

/**
 * The text fields of the content, in schema order: each one with a value is a citable passage
 * (`case_field`). Read by path, not by key order, so content read back from JSONB walks the same.
 */
function caseFields(content: CaseContentV1): { path: string; text: string }[] {
  const fields: { path: string; text: string }[] = [];
  const add = (path: string, text: string | null) => {
    if (text !== null) fields.push({ path, text });
  };
  const { header, event, product, classification, impact, investigation, capa } = content;
  add('header.externalReference', header.externalReference);
  add('header.title', header.title);
  add('event.areaOrProcess', event.areaOrProcess);
  add('event.description', event.description);
  event.immediateActions.forEach((a, i) => add(`event.immediateActions[${i}].description`, a.description));
  add('event.immediateActionsNotApplicable', event.immediateActionsNotApplicable);
  add('product.nameOrCode', product.nameOrCode);
  product.batches.forEach((b, i) => add(`product.batches[${i}].lot`, b.lot));
  add('product.marketActionAssessment', product.marketActionAssessment);
  add('classification.justification', classification.justification);
  for (const area of ['quality', 'patient', 'marketingAuthorization', 'validation', 'otherBatches'] as const) add(`impact.${area}.notes`, impact[area].notes);
  add('investigation.rootCauseStatement', investigation.rootCauseStatement);
  add('investigation.systemicCausesExcluded', investigation.systemicCausesExcluded);
  capa.actions.forEach((a, i) => {
    add(`capa.actions[${i}].description`, a.description);
    add(`capa.actions[${i}].ownerFunction`, a.ownerFunction);
  });
  add('capa.effectiveness.criterion', capa.effectiveness.criterion);
  add('capa.effectiveness.method', capa.effectiveness.method);
  add('capa.effectiveness.notNeededJustification', capa.effectiveness.notNeededJustification);
  add('capa.notApplicable', capa.notApplicable);
  return fields;
}

/** The content with the text at each path replaced by `@<handle>`, and the day it was submitted. */
function factsOf(content: CaseContentV1, submittedOn: string | null, handles: ReadonlyMap<string, string>): unknown {
  const facts: Record<string, unknown> = { ...structuredClone(content), submittedOn };
  for (const [path, handle] of handles) {
    const keys = path.replace(/\[(\d+)\]/g, '.$1').split('.');
    const last = keys.pop() as string;
    let node = facts;
    for (const key of keys) node = node[key] as Record<string, unknown>;
    node[last] = `@${handle}`;
  }
  return facts;
}

/** Every string of the facts but the handles through `forward`: values only, never the keys or a handle. */
function protectFacts(value: unknown, p: Protector): unknown {
  if (typeof value === 'string') return HANDLE_REF.test(value) ? value : p.forward(value);
  if (Array.isArray(value)) return value.map((v) => protectFacts(v, p));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, protectFacts(v, p)]));
  return value;
}

/**
 * The text sent for each chunk: chunks of one source in ordinal order, each run of consecutive
 * ordinals pseudonymized together, so a term cut by a chunk boundary is masked in both pieces.
 */
function protectChunks(p: Protector, chunks: readonly { chunkId: string; sourceId: string; ordinal: number; content: string }[], into: Map<string, string>): void {
  const bySource = new Map<string, Map<string, { ordinal: number; content: string; chunkId: string }>>();
  for (const c of chunks) {
    if (into.has(c.chunkId)) continue;
    const source = bySource.get(c.sourceId) ?? new Map<string, { ordinal: number; content: string; chunkId: string }>();
    source.set(c.chunkId, c);
    bySource.set(c.sourceId, source);
  }
  for (const source of bySource.values()) {
    const ordered = [...source.values()].sort((a, b) => a.ordinal - b.ordinal || compare(a.chunkId, b.chunkId));
    let run: typeof ordered = [];
    const flush = () => {
      forwardSequence(p, run.map((c) => c.content)).forEach((sent, i) => into.set((run[i] as { chunkId: string }).chunkId, sent));
      run = [];
    };
    for (const c of ordered) {
      const last = run.at(-1);
      if (last && c.ordinal !== last.ordinal + 1) flush();
      run.push(c);
    }
    flush();
  }
}

const queryOrder = (id: string) => {
  const i = (QUERY_DIMENSIONS as readonly string[]).indexOf(id);
  return i < 0 ? QUERY_DIMENSIONS.length : i;
};

/**
 * The hits of every query in turn (the first of each, then the second…), up to hitsPerQuery each.
 * Queries go in dimension order and each query's hits by score, then chunk id, as search ranks them,
 * so the input's order does not matter.
 */
function alternate<H extends SearchHit>(groups: readonly QueryHits<H>[], keep: (hit: H) => boolean): { queryId: string; hit: H }[] {
  const sorted = [...groups]
    .sort((a, b) => queryOrder(a.queryId) - queryOrder(b.queryId) || compare(a.queryId, b.queryId))
    .map((g) => ({ queryId: g.queryId, hits: g.hits.filter(keep).sort((a, b) => b.score - a.score || compare(a.chunkId, b.chunkId)).slice(0, CONTEXT_LIMITS.hitsPerQuery) }));
  const out: { queryId: string; hit: H }[] = [];
  for (let i = 0; i < CONTEXT_LIMITS.hitsPerQuery; i++) {
    for (const g of sorted) {
      const hit = g.hits[i];
      if (hit) out.push({ queryId: g.queryId, hit });
    }
  }
  return out;
}

const anchorsOf = (c: DocumentChunk) => ({
  chunkId: c.chunkId,
  ordinal: c.ordinal,
  content: c.content,
  sectionPath: [...c.sectionPath],
  pageStart: c.pageStart,
  pageEnd: c.pageEnd,
  pageLabelStart: c.pageLabelStart,
  pageLabelEnd: c.pageLabelEnd,
  paragraphStart: c.paragraphStart,
  paragraphEnd: c.paragraphEnd,
  charStart: c.charStart,
  charEnd: c.charEnd,
});

type Draft = Omit<ContextPassage, 'handle' | 'tokens'> & { sortKey: string };
type Caps = { tokens: number; bytes: number; passages: number };

/** The case as sent, what it leaves to the linked documents, and which of them go whole in it. */
function share(input: PlanInput) {
  const p = input.pseudonymizer;
  const language = input.content.header.language;
  // Numbered once and for all: what enters of each is only known at the end, and changes no number.
  const numbered = byVersion(promptDocuments(input.documents, [], []));
  const sizeOf = (d: Omit<BlockPassage, 'handle'>) => {
    const text = passageBlock({ ...d, handle: 'P000' }, language, numbered);
    return { tokens: tokensOf(text), bytes: jsonBytes(text) + jsonBytes(PASSAGE_SEPARATOR) };
  };

  const drafts = new Map<string, Draft & { tokens: number }>();
  const blank = { sectionPath: [], pageStart: null, pageEnd: null, pageLabelStart: null, pageLabelEnd: null, paragraphStart: null, paragraphEnd: null, charStart: null, charEnd: null };

  // 1. The case.
  let caseTokens = 0;
  let caseBytes = 0;
  caseFields(input.content).forEach(({ path, text }, ordinal) => {
    const draft: Draft = { kind: 'case_field', path, role: null, sourceId: null, chunkId: null, ordinal, content: text, sent: p.forward(text), ...blank, corpus: null, provenance: [], sortKey: '' };
    const size = sizeOf(draft);
    caseTokens += size.tokens;
    caseBytes += size.bytes;
    drafts.set(`field:${path}`, { ...draft, tokens: size.tokens });
  });
  const failedRules = input.ruleResults.filter((r) => r.outcome === 'failed');
  const rulesText = failedRules.length > 0 ? p.forward(ruleLines(failedRules)) : '';
  // Placeholder handles have the length of the real ones, so the facts' size is final.
  const placeholderFacts = canonicalJson(protectFacts(factsOf(input.content, input.submittedOn, new Map([...drafts.values()].map((d) => [d.path as string, 'P000']))), p));
  caseTokens += tokensOf(placeholderFacts) + tokensOf(rulesText);
  caseBytes += jsonBytes(placeholderFacts) + jsonBytes(rulesText);
  if (caseTokens > CONTEXT_LIMITS.caseTokens) return { ok: false as const, code: 'case_too_large' as const };
  const fixedBytes = requestBytes(buildMessages({ language, factsText: '', rulesText: '', documents: [], passages: [] }));
  if (fixedBytes + caseBytes > MAX_REQUEST_BYTES) return { ok: false as const, code: 'context_too_large' as const };

  const sopCaps: Caps = { tokens: CONTEXT_LIMITS.sopTokens, bytes: CONTEXT_LIMITS.sopTokens * CHARS_PER_TOKEN, passages: CONTEXT_LIMITS.sopPassages };
  const corpusCaps: Caps = { tokens: CONTEXT_LIMITS.corpusTokens, bytes: CONTEXT_LIMITS.corpusTokens * CHARS_PER_TOKEN, passages: CONTEXT_LIMITS.corpusPassages };
  // The list of linked documents takes its longest form, whatever enters of each.
  const listed = [...numbered.values()].flatMap((d) => {
    const lines = (['whole', 'partial', 'omitted'] as const).map((entered) => `${documentLines([{ ...d, entered }], language)}\n`);
    return lines.reduce((a, b) => (jsonBytes(b) > jsonBytes(a) ? b : a));
  }).join('');
  const listTokens = tokensOf(listed);
  const left: Caps = {
    tokens: CONTEXT_TOKEN_BUDGET - CONTEXT_LIMITS.instructionsTokens - caseTokens - sopCaps.tokens - corpusCaps.tokens - listTokens,
    bytes: Math.max(REQUEST_BYTE_BUDGET - fixedBytes - caseBytes - sopCaps.bytes - corpusCaps.bytes - jsonBytes(listed), 0),
    passages: CONTEXT_LIMITS.maxPassages - drafts.size - sopCaps.passages - corpusCaps.passages,
  };
  if (left.passages < 0) return { ok: false as const, code: 'case_too_large' as const };

  // What each chunk of a linked document is sent as, with the chunks around it.
  const sent = new Map<string, string>();
  protectChunks(p, input.documents.flatMap((d) => d.chunks.map((c) => ({ ...c, sourceId: d.versionId }))), sent);
  const sentOf = (chunkId: string) => sent.get(chunkId) as string;

  // Linked documents in fill order, whole while each fits.
  const sizeInRequest = (d: LinkedDocument, chunkId: string) => sizeOf({ kind: 'case_document', path: null, role: d.role, sourceId: d.versionId, corpus: null, sent: sentOf(chunkId) });
  const ordered = input.documents
    .map((d) => {
      const size = d.size ?? { tokens: 0, bytes: 0, chunks: d.chunks.length };
      if (!d.size) {
        for (const c of d.chunks) {
          const { tokens, bytes } = sizeInRequest(d, c.chunkId);
          size.tokens += tokens;
          size.bytes += bytes;
        }
      }
      return { d, size, whole: false };
    })
    .sort((a, b) => ROLE_ORDER[a.d.role] - ROLE_ORDER[b.d.role] || (a.d.role === 'evidence' ? a.size.tokens - b.size.tokens : 0) || compare(a.d.versionId, b.d.versionId));
  let documentTokens = listTokens;
  for (const document of ordered) {
    const { tokens, bytes, chunks } = document.size;
    if (tokens > left.tokens || bytes > left.bytes || chunks > left.passages) continue;
    document.whole = true;
    left.tokens -= tokens;
    left.bytes -= bytes;
    left.passages -= chunks;
    documentTokens += tokens;
  }
  return { ok: true as const, p, language, sizeOf, sizeInRequest, drafts, failedRules, rulesText, caseTokens, sopCaps, corpusCaps, left, sent, sentOf, ordered, documentTokens };
}

/** What deciding which linked documents go whole needs: everything but what searches find. */
export type PlanInput = Omit<ContextInput, 'documentHits' | 'sopHits' | 'corpusHits'>;
/** The linked versions that do not go whole, in fill order, and the size of each document measured here. */
export type PlanResult = { ok: true; notWhole: string[]; sizes: Record<string, DocumentSize> } | { ok: false; code: 'case_too_large' | 'context_too_large' };

/**
 * Which linked documents go whole, the same buildContext chooses, without building anything. A
 * document with a `size` is not measured again, so their texts can come a few at a time and the last
 * call, with every size, decides.
 */
export function planContext(input: PlanInput): PlanResult {
  const shared = share(input);
  if (!shared.ok) return shared;
  const measured = shared.ordered.filter(({ d }) => !d.size);
  return { ok: true, notWhole: shared.ordered.filter((o) => !o.whole).map(({ d }) => d.versionId), sizes: Object.fromEntries(measured.map(({ d, size }) => [d.versionId, size])) };
}

/**
 * Builds the context of one evaluation (stage E4, «Recuperación» and «Presupuesto de contexto y
 * coste»), a pure function of its input (an evaluation runs it in a child process, context-isolated.ts):
 *
 * 1. The case's content, every text field a passage, and its failed rules: always whole, or
 *    case_too_large above 40k tokens.
 * 2. Linked documents whole, by role (deviation report, investigation report, CAPA plan, linked SOPs,
 *    then evidence from smallest to largest), each one that fits in what is left; one that does not
 *    enters through its search hits, queries taking turns, and marks the context truncated.
 * 3. Current SOPs not linked to the case: up to 20 passages and 10k tokens, queries taking turns.
 * 4. The corpus, `current` items only: up to 24 passages and 12k tokens, queries taking turns.
 *
 * The list of linked documents the model reads is reserved before any of them enters. Every step
 * respects tokens and bytes at once: CONTEXT_TOKEN_BUDGET, and REQUEST_BYTE_BUDGET for the
 * serialized request, so text of two bytes per character is cut instead of failing whole. Sizes are
 * those of the blocks as sent (pseudonymized, with delimiters). A chunk found twice is one passage
 * with every provenance. Handles follow kind, source and ordinal, so they do not depend on the
 * input's order. The final messages are measured; above MAX_REQUEST_BYTES it is context_too_large.
 */
export function buildContext(input: ContextInput): ContextResult {
  const shared = share(input);
  if (!shared.ok) return shared;
  const { p, language, sizeOf, sizeInRequest, drafts, failedRules, rulesText, caseTokens, sopCaps, corpusCaps, left, sent, sentOf, ordered } = shared;
  let documentTokens = shared.documentTokens;

  // SOP and corpus hits, protected with the hits there are.
  const linked = new Set(input.documents.map((d) => d.versionId));
  const keepSop = (hit: SearchHit) => !linked.has(hit.sourceId);
  // Stage E4: draft, adopted_future and superseded items never enter.
  const keepCorpus = (hit: CorpusHit) => hit.state === 'current';
  protectChunks(p, input.sopHits.flatMap((g) => g.hits.filter(keepSop)), sent);
  protectChunks(p, input.corpusHits.flatMap((g) => g.hits.filter(keepCorpus)), sent);

  // 2. Linked documents that go whole.
  const notWhole = ordered.filter((o) => !o.whole).map(({ d }) => d.versionId);
  const roleOf = new Map(ordered.map(({ d }) => [d.versionId, d.role]));
  for (const { d, size } of ordered.filter((o) => o.whole)) {
    if (d.chunks.length !== size.chunks) throw new TypeError('a document that goes whole comes with all its chunks');
    for (const c of d.chunks) {
      drafts.set(`chunk:${c.chunkId}`, {
        kind: 'case_document',
        path: null,
        role: d.role,
        sourceId: d.versionId,
        ...anchorsOf(c),
        sent: sentOf(c.chunkId),
        corpus: null,
        provenance: [{ source: 'full_document' }],
        tokens: sizeInRequest(d, c.chunkId).tokens,
        sortKey: `${ROLE_ORDER[d.role]}:${d.versionId}`,
      });
    }
  }

  /** Adds search hits in turn within a block's caps; a chunk already in keeps one passage and gains the provenance. */
  const fill = <H extends SearchHit>(groups: readonly QueryHits<H>[], keep: (hit: H) => boolean, caps: Caps, make: (hit: H) => Omit<Draft, 'provenance' | 'sent'>): number => {
    let tokens = 0;
    let bytes = 0;
    let passages = 0;
    for (const { queryId, hit } of alternate(groups, keep)) {
      const provenance: Provenance = { source: 'search', queryId, textRank: hit.textRank, vectorRank: hit.vectorRank, score: hit.score };
      const key = `chunk:${hit.chunkId}`;
      const existing = drafts.get(key);
      if (existing) {
        existing.provenance.push(provenance);
        continue;
      }
      const draft = { ...make(hit), sent: sentOf(hit.chunkId) };
      const size = sizeOf(draft);
      if (tokens + size.tokens > caps.tokens || bytes + size.bytes > caps.bytes || passages + 1 > caps.passages) continue;
      tokens += size.tokens;
      bytes += size.bytes;
      passages++;
      drafts.set(key, { ...draft, provenance: [provenance], tokens: size.tokens });
    }
    return tokens;
  };

  const notWholeSet = new Set(notWhole);
  // Only hits of a chunk the document listed: its text was protected with its neighbours.
  documentTokens += fill(input.documentHits, (hit) => notWholeSet.has(hit.sourceId) && sent.has(hit.chunkId), left, (hit) => {
    const role = roleOf.get(hit.sourceId) ?? 'evidence';
    return { kind: 'case_document', path: null, role, sourceId: hit.sourceId, ...anchorsOf(hit), corpus: null, sortKey: `${ROLE_ORDER[role]}:${hit.sourceId}` };
  });

  // 3. Current SOPs the case does not link.
  const sopTokens = fill(input.sopHits, keepSop, sopCaps, (hit) => ({ kind: 'sop', path: null, role: null, sourceId: hit.sourceId, ...anchorsOf(hit), corpus: null, sortKey: hit.sourceId }));

  // 4. The corpus.
  const corpusTokens = fill(input.corpusHits, keepCorpus, corpusCaps, (hit) => ({
    kind: 'corpus',
    path: null,
    role: null,
    sourceId: hit.sourceId,
    ...anchorsOf(hit),
    corpus: { sourceCode: hit.sourceCode, sourceTitle: hit.sourceTitle, edition: hit.edition, language: hit.language, state: hit.state, licence: hit.licence, attribution: hit.attribution },
    sortKey: hit.sourceId,
  }));

  const passages = [...drafts.values()]
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || compare(a.sortKey, b.sortKey) || a.ordinal - b.ordinal)
    .map((draft, i): ContextPassage => {
      const { sortKey, ...passage } = draft;
      void sortKey;
      return { handle: `P${String(i + 1).padStart(3, '0')}`, ...passage };
    });
  const fieldHandles = new Map(passages.filter((x) => x.kind === 'case_field').map((x) => [x.path as string, x.handle]));
  const caseFacts = factsOf(input.content, input.submittedOn, fieldHandles);
  const factsText = canonicalJson(protectFacts(caseFacts, p));
  const entered = new Set(passages.map((x) => x.sourceId));
  const partialDocuments = notWhole.filter((v) => entered.has(v));
  const omittedDocuments = notWhole.filter((v) => !entered.has(v));
  const documents = promptDocuments(input.documents, partialDocuments, omittedDocuments);
  const messages = buildMessages({ language, factsText, rulesText, documents, passages: passages satisfies BlockPassage[] });
  const bodyBytes = requestBytes(messages);
  if (bodyBytes > MAX_REQUEST_BYTES) return { ok: false, code: 'context_too_large' };

  const tokens = {
    instructions: CONTEXT_LIMITS.instructionsTokens,
    case: caseTokens,
    documents: documentTokens,
    sop: sopTokens,
    corpus: corpusTokens,
    total: CONTEXT_LIMITS.instructionsTokens + caseTokens + documentTokens + sopTokens + corpusTokens,
  };
  return {
    ok: true,
    context: {
      language,
      passages,
      caseFacts,
      factsText,
      failedRules,
      rulesText,
      messages,
      contextTruncated: notWhole.length > 0,
      partialDocuments,
      omittedDocuments,
      documents,
      tokens,
      requestBytes: bodyBytes,
    },
  };
}