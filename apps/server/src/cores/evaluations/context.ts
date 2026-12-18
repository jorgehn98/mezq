import type { CaseContentV1, CaseDocumentRole, EvidenceKind, RuleResult } from '@mezq/contracts/cases';
import type { PassageKind } from '@mezq/contracts/evaluations';
import type { Pseudonymizer } from '../ai/index.ts';
import type { CorpusHit } from '../corpus/index.ts';
import type { SearchHit } from '../knowledge/index.ts';
import { canonicalJson } from '../../kernel/hash.ts';
import { QUERY_DIMENSIONS } from './queries.ts';

/** Tokens are estimated at 4 characters each, as KNW-D4, over the text the model receives (pseudonymized). */
export const CHARS_PER_TOKEN = 4;
/** The estimated input of one evaluation (owner, 2026-12-18): 600 000 characters. */
export const CONTEXT_TOKEN_BUDGET = 150_000;
/** The hard ceiling of the pseudonymized request body; above it the evaluation fails with context_too_large. */
export const MAX_REQUEST_BYTES = 720_000;

/** How the budget is shared (stage E4, «Presupuesto de contexto y coste»). Linked documents take what the others leave. */
export const CONTEXT_LIMITS = {
  /** Instructions, the output schema and the delimiters: fixed. prompt.test.ts checks the real ones fit. */
  instructionsTokens: 6_000,
  /** The case's content and its failed rules always go whole; above this the evaluation fails with case_too_large. */
  caseTokens: 40_000,
  sopPassages: 20,
  sopTokens: 10_000,
  corpusPassages: 24,
  corpusTokens: 12_000,
  /** Hits per query taken from each search. */
  hitsPerQuery: 10,
  /** The delimiters and anchor line around each passage. prompt.test.ts checks the real ones fit. */
  passageOverheadTokens: 50,
  /** Handles run from P001 to P999. */
  maxPassages: 999,
} as const;

/** A chunk of a linked document, in order, with its anchors (knowledge.chunksOf, T21). */
export type DocumentChunk = Pick<
  SearchHit,
  'chunkId' | 'ordinal' | 'content' | 'sectionPath' | 'pageStart' | 'pageEnd' | 'pageLabelStart' | 'pageLabelEnd' | 'paragraphStart' | 'paragraphEnd' | 'charStart' | 'charEnd'
>;

/** A document version linked to the revision, with all its chunks. */
export type LinkedDocument = { versionId: string; documentId: string; role: CaseDocumentRole; evidenceKind: EvidenceKind | null; chunks: readonly DocumentChunk[] };

/** The hits of one query, in the order search returned them. */
export type QueryHits<H> = { queryId: string; hits: readonly H[] };

export type ContextInput = {
  content: CaseContentV1;
  /** The submission's rule run; only failed results enter the prompt. */
  ruleResults: readonly RuleResult[];
  documents: readonly LinkedDocument[];
  /** Search within the linked documents; only hits of documents that do not fit whole are used. */
  documentHits: readonly QueryHits<SearchHit>[];
  /** Search within the current SOPs; hits of a linked document are left out. */
  sopHits: readonly QueryHits<SearchHit>[];
  /** Search within the active corpus release; only `current` items are used. */
  corpusHits: readonly QueryHits<CorpusHit>[];
  pseudonymizer: Pseudonymizer;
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
  /** As stored, in clear: the snapshot copies it and verification reads it. */
  content: string;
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
  /** Estimated over the pseudonymized content, delimiters included. */
  tokens: number;
};

export type Context = {
  passages: ContextPassage[];
  /**
   * The case's content with each text field replaced by the handle of its passage (`@P003`): the
   * dates, values and structure the model reads besides the citable text. The prompt writes it in
   * canonical JSON, so the order of its keys never changes the request.
   */
  caseFacts: unknown;
  failedRules: RuleResult[];
  contextTruncated: boolean;
  /** Linked versions that entered only through search, in fill order. */
  partialDocuments: string[];
  tokens: { instructions: number; case: number; documents: number; sop: number; corpus: number; total: number };
  /** Estimated size of the pseudonymized request body. */
  requestBytes: number;
};

export type ContextResult = { ok: true; context: Context } | { ok: false; code: 'case_too_large' | 'context_too_large' };

const ROLE_ORDER: Record<CaseDocumentRole, number> = { deviation_report: 0, investigation_report: 1, capa_plan: 2, sop: 3, evidence: 4 };
const KIND_ORDER: Record<PassageKind, number> = { case_field: 0, case_document: 1, sop: 2, corpus: 3 };

const tokensOf = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN);
const passageTokens = (forwarded: string) => tokensOf(forwarded) + CONTEXT_LIMITS.passageOverheadTokens;
/** Bytes of `text` inside the JSON body: UTF-8 of its escaped form, quotes left out. */
const jsonBytes = (text: string) => Buffer.byteLength(JSON.stringify(text), 'utf8') - 2;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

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

/** The content with the text at each path replaced by `@<handle>`. */
function factsOf(content: CaseContentV1, handles: ReadonlyMap<string, string>): unknown {
  const facts = structuredClone(content) as unknown as Record<string, unknown>;
  for (const [path, handle] of handles) {
    const keys = path.replace(/\[(\d+)\]/g, '.$1').split('.');
    const last = keys.pop() as string;
    let node = facts;
    for (const key of keys) node = node[key] as Record<string, unknown>;
    node[last] = `@${handle}`;
  }
  return facts;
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

type Draft = Omit<ContextPassage, 'handle'> & { sortKey: string };

/**
 * Builds the context of one evaluation (stage E4, «Recuperación» and «Presupuesto de contexto y
 * coste»), a pure function of its input:
 *
 * 1. The case's content, every text field a passage, and its failed rules: always whole, or
 *    case_too_large above 40k tokens.
 * 2. Linked documents whole, by role (deviation report, investigation report, CAPA plan, linked SOPs,
 *    then evidence from smallest to largest), each one that fits in what is left; one that does not
 *    enters through its search hits, queries taking turns, and marks the context truncated.
 * 3. Current SOPs not linked to the case: up to 20 passages and 10k tokens, queries taking turns.
 * 4. The corpus, `current` items only: up to 24 passages and 12k tokens, queries taking turns.
 *
 * Linked documents take what instructions, the case, SOPs and corpus leave of CONTEXT_TOKEN_BUDGET.
 * A chunk found twice is one passage with every provenance. Handles follow kind, source and
 * ordinal, so they do not depend on the input's order. Sizes are measured on the pseudonymized
 * text; the request body's estimate above MAX_REQUEST_BYTES is context_too_large.
 */
export function buildContext(input: ContextInput): ContextResult {
  const forwarded = new Map<string, string>();
  const forward = (key: string, text: string) => {
    let f = forwarded.get(key);
    if (f === undefined) {
      f = input.pseudonymizer.forward(text);
      forwarded.set(key, f);
    }
    return f;
  };

  const drafts = new Map<string, Draft>();
  const blank = { sectionPath: [], pageStart: null, pageEnd: null, pageLabelStart: null, pageLabelEnd: null, paragraphStart: null, paragraphEnd: null, charStart: null, charEnd: null };

  // 1. The case.
  let caseTokens = 0;
  caseFields(input.content).forEach(({ path, text }, ordinal) => {
    const tokens = passageTokens(forward(`field:${path}`, text));
    caseTokens += tokens;
    drafts.set(`field:${path}`, {
      kind: 'case_field',
      path,
      role: null,
      sourceId: null,
      chunkId: null,
      ordinal,
      content: text,
      ...blank,
      corpus: null,
      provenance: [],
      tokens,
      sortKey: '',
    });
  });
  const failedRules = input.ruleResults.filter((r) => r.outcome === 'failed');
  // The facts' size does not depend on which handles they name: all have the same length.
  const placeholderFacts = factsOf(input.content, new Map([...drafts.values()].map((d) => [d.path as string, 'P000'])));
  const factsText = input.pseudonymizer.forward(canonicalJson(placeholderFacts));
  const rulesText = JSON.stringify(failedRules);
  caseTokens += tokensOf(factsText) + tokensOf(rulesText);
  if (caseTokens > CONTEXT_LIMITS.caseTokens) return { ok: false, code: 'case_too_large' };

  const reserved = CONTEXT_LIMITS.sopPassages + CONTEXT_LIMITS.corpusPassages;
  let documentTokensLeft = CONTEXT_TOKEN_BUDGET - CONTEXT_LIMITS.instructionsTokens - caseTokens - CONTEXT_LIMITS.sopTokens - CONTEXT_LIMITS.corpusTokens;
  let documentPassagesLeft = CONTEXT_LIMITS.maxPassages - drafts.size - reserved;
  if (documentPassagesLeft < 0) return { ok: false, code: 'case_too_large' };

  // 2. Linked documents, whole while each fits.
  const ordered = [...input.documents]
    .map((d) => ({ d, tokens: d.chunks.reduce((n, c) => n + passageTokens(forward(`chunk:${c.chunkId}`, c.content)), 0) }))
    .sort((a, b) => ROLE_ORDER[a.d.role] - ROLE_ORDER[b.d.role] || (a.d.role === 'evidence' ? a.tokens - b.tokens : 0) || compare(a.d.versionId, b.d.versionId));
  const partial: string[] = [];
  const roleOf = new Map<string, CaseDocumentRole>();
  let documentTokens = 0;
  for (const { d, tokens } of ordered) {
    roleOf.set(d.versionId, d.role);
    if (tokens > documentTokensLeft || d.chunks.length > documentPassagesLeft) {
      partial.push(d.versionId);
      continue;
    }
    documentTokensLeft -= tokens;
    documentPassagesLeft -= d.chunks.length;
    documentTokens += tokens;
    for (const c of d.chunks) {
      drafts.set(`chunk:${c.chunkId}`, {
        kind: 'case_document',
        path: null,
        role: d.role,
        sourceId: d.versionId,
        ...anchorsOf(c),
        corpus: null,
        provenance: [{ source: 'full_document' }],
        tokens: passageTokens(forward(`chunk:${c.chunkId}`, c.content)),
        sortKey: `${ROLE_ORDER[d.role]}:${d.versionId}`,
      });
    }
  }

  /** Adds search hits in turn within a block's caps; a chunk already in keeps one passage and gains the provenance. */
  const fill = <H extends SearchHit>(
    groups: readonly QueryHits<H>[],
    keep: (hit: H) => boolean,
    caps: { tokens: number; passages: number },
    make: (hit: H, tokens: number) => Omit<Draft, 'provenance'>,
  ): number => {
    let tokens = 0;
    let passages = 0;
    for (const { queryId, hit } of alternate(groups, keep)) {
      const provenance: Provenance = { source: 'search', queryId, textRank: hit.textRank, vectorRank: hit.vectorRank, score: hit.score };
      const key = `chunk:${hit.chunkId}`;
      const existing = drafts.get(key);
      if (existing) {
        existing.provenance.push(provenance);
        continue;
      }
      const cost = passageTokens(forward(key, hit.content));
      if (tokens + cost > caps.tokens || passages + 1 > caps.passages) continue;
      tokens += cost;
      passages++;
      drafts.set(key, { ...make(hit, cost), provenance: [provenance] });
    }
    return tokens;
  };

  const partialSet = new Set(partial);
  documentTokens += fill(
    input.documentHits,
    (hit) => partialSet.has(hit.sourceId),
    { tokens: documentTokensLeft, passages: documentPassagesLeft },
    (hit, tokens) => ({ kind: 'case_document', path: null, role: roleOf.get(hit.sourceId) ?? null, sourceId: hit.sourceId, ...anchorsOf(hit), corpus: null, tokens, sortKey: `${ROLE_ORDER[roleOf.get(hit.sourceId) ?? 'evidence']}:${hit.sourceId}` }),
  );

  // 3. Current SOPs the case does not link.
  const linked = new Set(input.documents.map((d) => d.versionId));
  const sopTokens = fill(
    input.sopHits,
    (hit) => !linked.has(hit.sourceId),
    { tokens: CONTEXT_LIMITS.sopTokens, passages: CONTEXT_LIMITS.sopPassages },
    (hit, tokens) => ({ kind: 'sop', path: null, role: null, sourceId: hit.sourceId, ...anchorsOf(hit), corpus: null, tokens, sortKey: hit.sourceId }),
  );

  // 4. The corpus, current items only (stage E4: draft, adopted_future and superseded never enter).
  const corpusTokens = fill(
    input.corpusHits,
    (hit) => hit.state === 'current',
    { tokens: CONTEXT_LIMITS.corpusTokens, passages: CONTEXT_LIMITS.corpusPassages },
    (hit, tokens) => ({
      kind: 'corpus',
      path: null,
      role: null,
      sourceId: hit.sourceId,
      ...anchorsOf(hit),
      corpus: { sourceCode: hit.sourceCode, sourceTitle: hit.sourceTitle, edition: hit.edition, language: hit.language, state: hit.state, licence: hit.licence, attribution: hit.attribution },
      tokens,
      sortKey: hit.sourceId,
    }),
  );

  const passages = [...drafts.entries()]
    .sort(([, a], [, b]) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || compare(a.sortKey, b.sortKey) || a.ordinal - b.ordinal)
    .map(([, draft], i): ContextPassage => {
      const { sortKey, ...passage } = draft;
      void sortKey;
      return { handle: `P${String(i + 1).padStart(3, '0')}`, ...passage };
    });
  const fieldHandles = new Map(passages.filter((p) => p.kind === 'case_field').map((p) => [p.path as string, p.handle]));

  const tokens = {
    instructions: CONTEXT_LIMITS.instructionsTokens,
    case: caseTokens,
    documents: documentTokens,
    sop: sopTokens,
    corpus: corpusTokens,
    total: CONTEXT_LIMITS.instructionsTokens + caseTokens + documentTokens + sopTokens + corpusTokens,
  };
  const requestBytes =
    (CONTEXT_LIMITS.instructionsTokens + CONTEXT_LIMITS.passageOverheadTokens * passages.length) * CHARS_PER_TOKEN +
    jsonBytes(factsText) +
    jsonBytes(rulesText) +
    passages.reduce((n, p) => n + jsonBytes(forwarded.get(p.kind === 'case_field' ? `field:${p.path}` : `chunk:${p.chunkId}`) as string), 0);
  if (requestBytes > MAX_REQUEST_BYTES) return { ok: false, code: 'context_too_large' };

  return {
    ok: true,
    context: {
      passages,
      caseFacts: factsOf(input.content, fieldHandles),
      failedRules,
      contextTruncated: partial.length > 0,
      partialDocuments: partial,
      tokens,
      requestBytes,
    },
  };
}