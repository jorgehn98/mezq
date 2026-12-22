import { randomUUID } from 'node:crypto';
import type { Locale } from '@mezq/contracts';
import type { CaseContentV1, CaseDocumentRole, EvidenceKind, RuleResult } from '@mezq/contracts/cases';
import type { PassageKind } from '@mezq/contracts/evaluations';
import { now } from '../../kernel/clock.ts';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { createPseudonymizer, PROFILES, type Ai, type EmbeddingProfileId } from '../ai/index.ts';
import type { RevisionSnapshot } from '../cases/index.ts';
import { activeRelease, searchActiveRelease, type ActiveRelease, type CorpusHit } from '../corpus/index.ts';
import { currentSops, EMBEDDING_PROFILE, SOURCE_KIND } from '../documents/index.ts';
import { chunksOf, search, type SearchHit } from '../knowledge/index.ts';
import type { Trx } from './actions.ts';
import { CONSUMER } from './actions.ts';
import { CONTEXT_LIMITS, CONTEXT_TOKEN_BUDGET, MAX_REQUEST_BYTES, REQUEST_BYTE_BUDGET, type Context, type ContextPassage, type QueryHits } from './context.ts';
import { buildContextIsolated } from './context-isolated.ts';
import { buildMessages, promptDocuments, ruleLines, type BlockPassage, type PromptDocument } from './prompt.ts';
import { queriesFor, RETRIEVAL_VERSION, type RetrievalQuery } from './queries.ts';

/**
 * The corpus as an evaluation reads it: its active release and the search within it (CRP-D1). The
 * release is one for the whole platform, so tests running in parallel pass their own reader instead
 * of activating releases under each other (EVL-D8).
 */
export type CorpusReader = { activeRelease: typeof activeRelease; searchActiveRelease: typeof searchActiveRelease };
export const CORPUS: CorpusReader = { activeRelease, searchActiveRelease };

/** The retrieval's parameters as the snapshot records them (EVL-D2, EVL-D3): whole numbers only. */
export const RETRIEVAL_PARAMS: Record<string, number> = {
  ...CONTEXT_LIMITS,
  contextTokenBudget: CONTEXT_TOKEN_BUDGET,
  maxRequestBytes: MAX_REQUEST_BYTES,
  requestByteBudget: REQUEST_BYTE_BUDGET,
};

/** What freezing needs from the first transaction: the revision, the release and the queries. */
export type Prepared = { revision: RevisionSnapshot; release: ActiveRelease; queries: RetrievalQuery[] };

/** The query vectors: under the library's profile, and under the release's when it is another. */
export type QueryVectors = { library: number[][]; corpus: number[][]; callIds: string[] };

const isEmbeddingProfile = (id: string): id is EmbeddingProfileId => id in PROFILES && PROFILES[id as keyof typeof PROFILES].kind === 'embedding';

/** The release and queries of a revision, or `corpus_unavailable` without an active release whose profile this deployment knows. */
export async function prepare(trx: Trx, corpus: CorpusReader, revision: RevisionSnapshot): Promise<Prepared | 'corpus_unavailable'> {
  const release = await corpus.activeRelease(trx);
  if (!release || !isEmbeddingProfile(release.embeddingProfile)) return 'corpus_unavailable';
  return { revision, release, queries: queriesFor(revision.content) };
}

/**
 * One embeddings call for the queries under the library's profile and, when the release was indexed
 * under another, a second one under its own (stage E4, «Recuperación»). The queries go in clear to
 * the pinned provider (owner, 2026-12-18). Throws AiError as `ai.embed` does.
 */
export async function embedQueries(ai: Pick<Ai, 'embed'>, organizationId: string, prepared: Prepared, signal: AbortSignal): Promise<QueryVectors> {
  const texts = prepared.queries.map((q) => q.text);
  if (texts.length === 0) return { library: [], corpus: [], callIds: [] };
  const embed = (profile: EmbeddingProfileId) => ai.embed({ organizationId, profile, purpose: 'query', texts, consumer: CONSUMER.retrieve, signal });
  const library = await embed(EMBEDDING_PROFILE);
  if (prepared.release.embeddingProfile === EMBEDDING_PROFILE) return { library: library.vectors, corpus: library.vectors, callIds: [library.callId] };
  const corpus = await embed(prepared.release.embeddingProfile as EmbeddingProfileId);
  return { library: library.vectors, corpus: corpus.vectors, callIds: [library.callId, corpus.callId] };
}

/** A passage's hash in the snapshot: every field, fractional scores written as text (canonical JSON takes integers only, EVL-D3). */
function passageHash(p: ContextPassage): string {
  const provenance = p.provenance.map((x) => (x.source === 'search' ? { ...x, score: String(x.score) } : x));
  const { tokens, ...rest } = p;
  return sha256Hex(canonicalJson({ ...rest, tokens, provenance }));
}

/** The messages as they would be with every text in clear: the snapshot's input_sha256, the same whatever the terms (EVL-D8). A run records the hash of what it sent. */
function clearInputSha256({ language, caseFacts, failedRules, documents, passages }: Context): string {
  const messages = buildMessages({
    language,
    factsText: canonicalJson(caseFacts),
    rulesText: failedRules.length > 0 ? ruleLines(failedRules) : '',
    documents,
    passages: passages.map((p) => ({ ...p, sent: p.content })),
  });
  return sha256Hex(canonicalJson(messages));
}

// The day an open investigation's duration counts to (CAS-D7).
const BRUSSELS_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels', year: 'numeric', month: '2-digit', day: '2-digit' });

/** What a freeze takes besides the transaction. */
export type FreezeInput = {
  organizationId: string;
  evaluationId: string;
  prepared: Prepared;
  vectors: QueryVectors;
  /** The organization's pseudonym terms. */
  terms: readonly string[];
  corpus: CorpusReader;
  /** For tests: the submission's day instead of the real one (EvaluationsOptions.submittedOn). */
  submittedOn?: (content: CaseContentV1) => string;
  signal?: AbortSignal;
};

/**
 * Retrieves and freezes the snapshot of one evaluation in the caller's transaction (stage E4,
 * «Recuperación»): the linked documents whole in their order, search within them, the current SOPs
 * not linked and the corpus' `current` items, the context built and pseudonymized with the
 * organization's terms in a worker thread, then the snapshot and its passages written, both copied texts and their
 * hashes. Returns the context's failure code when it does not fit, or `corpus_unavailable` when the
 * release changed since `prepare`.
 */
export async function freeze(
  trx: Trx,
  input: FreezeInput,
): Promise<{ ok: true; snapshotId: string } | { ok: false; code: 'case_too_large' | 'context_too_large' | 'corpus_unavailable' }> {
  const { organizationId, evaluationId, prepared, vectors, terms } = input;
  const pseudonymizer = createPseudonymizer(terms);
  const { revision, release, queries } = prepared;
  const scope = { organizationId };
  const linked = revision.documents;
  const documents = [];
  for (const link of linked) {
    const chunks = await chunksOf(trx, scope, { kind: SOURCE_KIND, id: link.versionId });
    documents.push({ versionId: link.versionId, documentId: link.documentId, role: link.role, evidenceKind: link.evidenceKind, chunks });
  }
  const linkedIds = linked.map((l) => l.versionId);
  const sops = await currentSops(trx, organizationId);
  const sopIds = sops.map((s) => s.versionId).filter((id) => !linkedIds.includes(id));

  const failedRules = (revision.ruleRun?.results ?? []).filter((r) => r.outcome === 'failed');
  const sopHits: QueryHits<SearchHit>[] = [];
  const corpusHits: QueryHits<CorpusHit>[] = [];
  const vectorOf = (i: number) => ({ profile: EMBEDDING_PROFILE, values: vectors.library[i] as number[] });
  for (const [i, query] of queries.entries()) {
    if (sopIds.length > 0) sopHits.push({ queryId: query.id, hits: await search(trx, { scope, query: query.words, vector: vectorOf(i), sourceIds: sopIds, limit: CONTEXT_LIMITS.hitsPerQuery }) });
    const found = await input.corpus.searchActiveRelease(trx, { query: query.words, vector: vectors.corpus[i], limit: CONTEXT_LIMITS.hitsPerQuery, states: ['current'] });
    // Another release activated since prepare: its vectors may be of another profile.
    if (!found || found.release.id !== release.id) return { ok: false, code: 'corpus_unavailable' };
    corpusHits.push({ queryId: query.id, hits: found.hits });
  }

  // Which linked documents do not go whole does not depend on what search finds within them: a first
  // build without those hits tells, and search looks within those documents only, so a document that
  // went whole never takes their hits' places (EVL-D8).
  const submittedOn = input.submittedOn?.(revision.content) ?? (revision.ruleRun && BRUSSELS_DAY.format(revision.ruleRun.submittedAt));
  const base = { content: revision.content, submittedOn, ruleResults: failedRules, documents, sopHits, corpusHits, terms };
  const whole = await buildContextIsolated({ ...base, documentHits: [] }, input.signal);
  if (!whole.ok) return whole;
  const notWhole = whole.context.omittedDocuments;
  const documentHits: QueryHits<SearchHit>[] = [];
  if (notWhole.length > 0) {
    for (const [i, query] of queries.entries()) {
      documentHits.push({ queryId: query.id, hits: await search(trx, { scope, query: query.words, vector: vectorOf(i), sourceIds: notWhole, limit: CONTEXT_LIMITS.hitsPerQuery }) });
    }
  }
  const built = notWhole.length > 0 ? await buildContextIsolated({ ...base, documentHits }, input.signal) : whole;
  if (!built.ok) return built;
  const context = built.context;

  const snapshotId = randomUUID();
  const frozenAt = now();
  const passages = context.passages.map((p) => ({ id: randomUUID(), passage: p, sha256: passageHash(p) }));
  const pseudonymization = { enabled: pseudonymizer.enabled, termCount: pseudonymizer.termCount, termsSha256: pseudonymizer.termsSha256, schemeVersion: pseudonymizer.schemeVersion };
  const sources = {
    documents: linked.map((l) => ({ role: l.role, evidenceKind: l.evidenceKind, documentId: l.documentId, versionId: l.versionId, sha256: l.sha256 })),
    sops: sops.map((s) => ({ documentId: s.documentId, versionId: s.versionId, number: s.number, sha256: s.sha256 })),
  };
  const corpusRelease = { id: release.id, number: release.number, manifestSha256: release.manifestSha256, embeddingProfile: release.embeddingProfile };
  const inputSha256 = clearInputSha256(context);
  const snapshotSha256 = sha256Hex(
    canonicalJson({
      evaluationId,
      revision: { caseId: revision.caseId, revisionId: revision.revisionId, contentSha256: revision.contentSha256 },
      ruleset: revision.ruleRun ? { runId: revision.ruleRun.id, version: revision.ruleRun.rulesetVersion, sha256: revision.ruleRun.rulesetSha256 } : null,
      failedRules: context.failedRules,
      corpusRelease,
      libraryEmbeddingProfile: EMBEDDING_PROFILE,
      retrieval: { version: RETRIEVAL_VERSION, params: RETRIEVAL_PARAMS },
      sources,
      queries,
      embeddingCallIds: vectors.callIds,
      pseudonymization,
      language: context.language,
      factsSha256: sha256Hex(context.factsText),
      rulesSha256: sha256Hex(context.rulesText),
      contextTruncated: context.contextTruncated,
      partialDocuments: context.partialDocuments,
      omittedDocuments: context.omittedDocuments,
      inputSha256,
      tokens: context.tokens,
      requestBytes: context.requestBytes,
      frozenAt: frozenAt.toISOString(),
      passages: passages.map((p) => ({ handle: p.passage.handle, sha256: p.sha256 })),
    }),
  );

  await trx
    .insertInto('snapshots')
    .values({
      id: snapshotId,
      organization_id: organizationId,
      evaluation_id: evaluationId,
      frozen_at: frozenAt,
      failed_rules: JSON.stringify(context.failedRules),
      corpus_release_id: release.id,
      corpus_release_number: release.number,
      corpus_manifest_sha256: release.manifestSha256,
      corpus_embedding_profile: release.embeddingProfile,
      library_embedding_profile: EMBEDDING_PROFILE,
      retrieval_version: RETRIEVAL_VERSION,
      retrieval_params: JSON.stringify(RETRIEVAL_PARAMS),
      sources: JSON.stringify(sources),
      queries: JSON.stringify(queries),
      embedding_call_ids: vectors.callIds,
      pseudonymization: JSON.stringify(pseudonymization),
      language: context.language,
      facts_sent: context.factsText,
      rules_sent: context.rulesText,
      context_truncated: context.contextTruncated,
      partial_documents: context.partialDocuments,
      omitted_documents: context.omittedDocuments,
      tokens: JSON.stringify(context.tokens),
      request_bytes: context.requestBytes,
      input_sha256: inputSha256,
      snapshot_sha256: snapshotSha256,
    })
    .execute();
  // Batches stay far below Postgres' 65 535 parameters.
  for (let i = 0; i < passages.length; i += 500) {
    await trx
      .insertInto('passages')
      .values(
        passages.slice(i, i + 500).map(({ id, passage: p }) => ({
          id,
          organization_id: organizationId,
          snapshot_id: snapshotId,
          handle: p.handle,
          kind: p.kind,
          path: p.path,
          role: p.role,
          source_id: p.sourceId,
          chunk_id: p.chunkId,
          ordinal: p.ordinal,
          section_path: p.sectionPath,
          page_start: p.pageStart,
          page_end: p.pageEnd,
          page_label_start: p.pageLabelStart,
          page_label_end: p.pageLabelEnd,
          paragraph_start: p.paragraphStart,
          paragraph_end: p.paragraphEnd,
          char_start: p.charStart,
          char_end: p.charEnd,
          content: p.content,
          content_sha256: sha256Hex(p.content),
          sent: p.sent,
          sent_sha256: sha256Hex(p.sent),
          corpus: p.corpus && JSON.stringify(p.corpus),
          provenance: JSON.stringify(p.provenance),
          tokens: p.tokens,
        })),
      )
      .execute();
  }
  return { ok: true, snapshotId };
}

/** A stored passage as a run sends and verifies it. */
export type StoredPassage = BlockPassage & { id: string; content: string };

/** What a run reads back of its evaluation's snapshot: the protected texts, the passages and the pseudonymization. */
export type StoredSnapshot = {
  id: string;
  language: Locale;
  factsText: string;
  rulesText: string;
  failedRules: RuleResult[];
  /** The linked documents as the messages list them. */
  documents: PromptDocument[];
  passages: StoredPassage[];
  pseudonymization: { enabled: boolean; termsSha256: string; schemeVersion: string };
};

/** The snapshot of an evaluation, with its passages by handle; undefined before it is frozen. */
export async function storedSnapshot(trx: Trx, evaluationId: string): Promise<StoredSnapshot | undefined> {
  const row = await trx
    .selectFrom('snapshots')
    .select(['id', 'language', 'facts_sent', 'rules_sent', 'failed_rules', 'pseudonymization', 'sources', 'partial_documents', 'omitted_documents'])
    .where('evaluation_id', '=', evaluationId)
    .executeTakeFirst();
  if (!row) return undefined;
  const passages = await trx
    .selectFrom('passages')
    .select(['id', 'handle', 'kind', 'path', 'role', 'source_id', 'corpus', 'sent', 'content'])
    .where('snapshot_id', '=', row.id)
    .orderBy('handle')
    .execute();
  return {
    id: row.id,
    language: row.language as Locale,
    factsText: row.facts_sent,
    rulesText: row.rules_sent,
    failedRules: row.failed_rules as unknown as RuleResult[],
    documents: promptDocuments((row.sources as unknown as { documents: { versionId: string; role: CaseDocumentRole; evidenceKind: EvidenceKind | null }[] }).documents, row.partial_documents, row.omitted_documents),
    passages: passages.map((p) => ({
      id: p.id,
      handle: p.handle,
      kind: p.kind as PassageKind,
      path: p.path,
      role: p.role as CaseDocumentRole | null,
      sourceId: p.source_id,
      corpus: p.corpus as unknown as ContextPassage['corpus'],
      sent: p.sent,
      content: p.content,
    })),
    pseudonymization: row.pseudonymization as unknown as StoredSnapshot['pseudonymization'],
  };
}