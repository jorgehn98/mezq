import { randomUUID } from 'node:crypto';
import type { Locale } from '@mezq/contracts';
import type { CaseContentV1, CaseDocumentRole, EvidenceKind, RuleResult } from '@mezq/contracts/cases';
import type { PassageKind } from '@mezq/contracts/evaluations';
import { now } from '../../kernel/clock.ts';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { createPseudonymizer, PROFILES, pseudonymTerms, pseudonymTermsSha256, type Ai, type EmbeddingProfileId } from '../ai/index.ts';
import type { RevisionSnapshot } from '../cases/index.ts';
import { activeRelease, searchActiveRelease, type ActiveRelease, type CorpusHit } from '../corpus/index.ts';
import { currentSops, EMBEDDING_PROFILE, SOURCE_KIND } from '../documents/index.ts';
import { chunksOf, search, textsOf, type SearchHit, type SourceChunk } from '../knowledge/index.ts';
import { CONSUMER, type EvaluationsDb, type Trx } from './actions.ts';
import { CONTEXT_LIMITS, CONTEXT_TOKEN_BUDGET, MAX_REQUEST_BYTES, nearHits, REQUEST_BYTE_BUDGET, type Context, type ContextPassage, type DocumentSize, type QueryHits } from './context.ts';
import { buildContextIsolated, PLAN_CHARS, planContextIsolated } from './context-isolated.ts';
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

/** What retrieving takes. */
export type RetrieveInput = {
  organizationId: string;
  prepared: Prepared;
  vectors: QueryVectors;
  corpus: CorpusReader;
  /** For tests: the submission's day instead of the real one (EvaluationsOptions.submittedOn). */
  submittedOn?: (content: CaseContentV1) => string;
  signal?: AbortSignal;
};

/** A linked document in the snapshot's sources. */
type LinkedSource = { role: CaseDocumentRole; evidenceKind: EvidenceKind | null; documentId: string; versionId: string; sha256: string; pagesWithoutText: number[] };

/** Everything a snapshot holds, read and built but not written yet, with what `unchanged` compares. */
export type Retrieved = {
  prepared: Prepared;
  vectors: QueryVectors;
  release: ActiveRelease;
  context: Context;
  pseudonymization: { enabled: boolean; termCount: number; termsSha256: string; schemeVersion: string };
  sources: { documents: LinkedSource[]; sops: { documentId: string; versionId: string; number: number; sha256: string }[] };
  /** The text each linked version and each SOP version found had when it was read (textMark). */
  texts: ReadonlyMap<string, string>;
};

/** The text stored for each version: another extraction of it gives another mark, or none. */
async function textMarks(trx: Trx, organizationId: string, versionIds: readonly string[]) {
  const texts = await textsOf(trx, { organizationId }, SOURCE_KIND, versionIds);
  return { texts, marks: new Map([...texts].map(([id, t]) => [id, `${t.pipelineVersion}:${t.contentSha256}`])) };
}

/**
 * Why nothing was retrieved: the context's code; `corpus_unavailable`, the vectors are not of the
 * active release's profile; `unavailable`, its process crashed (context-isolated.ts); `changed`, a
 * document was replaced meanwhile and it is worth another try.
 */
type Unretrieved = { ok: false; code: 'case_too_large' | 'context_too_large' | 'corpus_unavailable' | 'unavailable' | 'changed' };
/** The size of a document not measured yet, in a plan whose answer is not the last. */
const UNMEASURED: DocumentSize = { tokens: 0, bytes: 0, chunks: 0 };

/**
 * Retrieves what an evaluation reads and builds its context (stage E4, «Recuperación»): the linked
 * documents whole in their order, search within the rest, the current SOPs not linked and the corpus'
 * `current` items, pseudonymized with the organization's terms in a child process. It writes nothing
 * and holds no lock: with a large library it takes seconds, and the transaction that writes the
 * snapshot holds the job's row, which its heartbeat needs (decision 0004).
 *
 * Neither this process nor the child ever holds the text of every linked document: they are read and
 * measured a few at a time (planContext), then only what can enter is read again, the documents that go whole
 * and what surrounds the hits of the others (EVL-D2). Its reads are therefore several short
 * transactions, and `unchanged` says afterwards whether what they read still holds.
 */
export async function retrieve(db: EvaluationsDb, input: RetrieveInput): Promise<{ ok: true; retrieved: Retrieved } | Unretrieved> {
  const { organizationId, prepared, vectors, signal } = input;
  const { revision, queries } = prepared;
  const scope = { organizationId };
  const linked = revision.documents;
  const linkedIds = linked.map((l) => l.versionId);
  const reading = <T>(fn: (trx: Trx) => Promise<T>) => withTenant(db, organizationId, null, fn, { snapshot: true });
  const chunksIn = (trx: Trx, id: string) => chunksOf(trx, scope, { kind: SOURCE_KIND, id });

  const first = await reading(async (trx) => ({ terms: await pseudonymTerms(trx, organizationId), ...(await textMarks(trx, organizationId, linkedIds)) }));
  const { terms } = first;
  const pagesWithoutText = (versionId: string) => first.texts.get(versionId)?.pagesWithoutText ?? [];
  const submittedOn = input.submittedOn?.(revision.content) ?? (revision.ruleRun && BRUSSELS_DAY.format(revision.ruleRun.submittedAt));
  const failedRules = (revision.ruleRun?.results ?? []).filter((r) => r.outcome === 'failed');
  const base = { content: revision.content, submittedOn, ruleResults: failedRules, terms };

  // Which linked documents go whole does not depend on what search finds within the others, so it is
  // decided first, and search looks within those others only: a document that went whole never takes
  // their hits' places (EVL-D8).
  const sizes = new Map<string, DocumentSize>();
  const documentsWith = (texts: ReadonlyMap<string, SourceChunk[]>, size: (versionId: string) => DocumentSize | undefined) =>
    linked.map((l) => ({ versionId: l.versionId, documentId: l.documentId, role: l.role, evidenceKind: l.evidenceKind, pagesWithoutText: pagesWithoutText(l.versionId), chunks: texts.get(l.versionId) ?? [], size: size(l.versionId) }));
  let batch = new Map<string, SourceChunk[]>();
  let chars = 0;
  const measure = async () => {
    const texts = batch;
    batch = new Map();
    chars = 0;
    const plan = await planContextIsolated({ ...base, documents: documentsWith(texts, (id) => (texts.has(id) ? undefined : (sizes.get(id) ?? UNMEASURED))) }, signal);
    if (plan.ok) for (const [id, size] of Object.entries(plan.sizes)) sizes.set(id, size);
    return plan;
  };
  for (const id of linkedIds) {
    const chunks = await reading((trx) => chunksIn(trx, id));
    const length = chunks.reduce((n, c) => n + c.content.length, 0);
    if (batch.size > 0 && chars + length > PLAN_CHARS) {
      const plan = await measure();
      if (!plan.ok) return plan;
    }
    batch.set(id, chunks);
    chars += length;
  }
  // The last one has every size: it decides.
  const plan = await measure();
  if (!plan.ok) return plan;
  const notWhole = new Set(plan.notWhole);

  const read = await reading(async (trx) => {
    // Another release since prepare is as good while its vectors are of the profile already asked for.
    const release = await input.corpus.activeRelease(trx);
    if (!release || release.embeddingProfile !== prepared.release.embeddingProfile) return null;
    /** The best hits of each query within some versions of the library. */
    const within = async (sourceIds: readonly string[]): Promise<QueryHits<SearchHit>[]> => {
      const found: QueryHits<SearchHit>[] = [];
      if (sourceIds.length === 0) return found;
      for (const [i, query] of queries.entries()) {
        signal?.throwIfAborted();
        const vector = { profile: EMBEDDING_PROFILE, values: vectors.library[i] as number[] };
        found.push({ queryId: query.id, hits: await search(trx, { scope, query: query.words, vector, sourceIds: [...sourceIds], limit: CONTEXT_LIMITS.hitsPerQuery }) });
      }
      return found;
    };
    const sops = await currentSops(trx, organizationId);
    const sopHits = await within(sops.map((s) => s.versionId).filter((id) => !linkedIds.includes(id)));
    const corpusHits: QueryHits<CorpusHit>[] = [];
    for (const [i, query] of queries.entries()) {
      signal?.throwIfAborted();
      const found = await input.corpus.searchActiveRelease(trx, { query: query.words, vector: vectors.corpus[i], limit: CONTEXT_LIMITS.hitsPerQuery, states: ['current'] });
      if (!found || found.release.id !== release.id) return null;
      corpusHits.push({ queryId: query.id, hits: found.hits });
    }
    const documentHits = await within(plan.notWhole);
    const hits = documentHits.flatMap((q) => q.hits);
    const hitIds = new Set(hits.map((h) => h.chunkId));
    const texts = new Map<string, SourceChunk[]>();
    for (const id of linkedIds) {
      if (!notWhole.has(id)) texts.set(id, await chunksIn(trx, id));
      else if (hits.some((h) => h.sourceId === id)) texts.set(id, nearHits(await chunksIn(trx, id), hitIds));
    }
    const { marks } = await textMarks(trx, organizationId, [...new Set(sopHits.flatMap((q) => q.hits.map((h) => h.sourceId)))]);
    return { release, sops, sopHits, corpusHits, documentHits, texts, marks };
  });
  if (!read) return { ok: false, code: 'corpus_unavailable' };
  // Replaced since it was measured: its place in the context was decided on another text.
  if (![...read.texts].every(([id, chunks]) => notWhole.has(id) || chunks.length === sizes.get(id)?.chunks)) return { ok: false, code: 'changed' };

  const { release, sops, sopHits, corpusHits, documentHits } = read;
  const built = await buildContextIsolated({ ...base, documents: documentsWith(read.texts, (id) => sizes.get(id)), documentHits, sopHits, corpusHits }, signal);
  if (!built.ok) return built;
  const { enabled, termCount, termsSha256, schemeVersion } = createPseudonymizer(terms);
  return {
    ok: true,
    retrieved: {
      prepared,
      vectors,
      release,
      context: built.context,
      pseudonymization: { enabled, termCount, termsSha256, schemeVersion },
      sources: {
        documents: linked.map((l) => ({ role: l.role, evidenceKind: l.evidenceKind, documentId: l.documentId, versionId: l.versionId, sha256: l.sha256, pagesWithoutText: pagesWithoutText(l.versionId) })),
        sops: sops.map((s) => ({ documentId: s.documentId, versionId: s.versionId, number: s.number, sha256: s.sha256 })),
      },
      texts: new Map([...read.marks, ...first.marks]),
    },
  };
}

/**
 * Whether what a snapshot is about to hold is still so, in the transaction that writes it: the active
 * release, the list of terms, the text of every linked document, and every SOP quoted still current
 * with the text that was read. An SOP added meanwhile, or a new version of one that was not quoted,
 * changes nothing the model is told, and does not count: a library being loaded would never let an evaluation freeze.
 */
export async function unchanged(trx: Trx, organizationId: string, corpus: CorpusReader, { release, context, pseudonymization, sources, texts }: Retrieved): Promise<boolean> {
  if ((await corpus.activeRelease(trx))?.id !== release.id) return false;
  if (pseudonymTermsSha256(await pseudonymTerms(trx, organizationId)) !== pseudonymization.termsSha256) return false;
  const quoted = [...new Set(context.passages.flatMap((p) => (p.kind === 'sop' && p.sourceId !== null ? [p.sourceId] : [])))];
  const current = new Set((await currentSops(trx, organizationId)).map((s) => s.versionId));
  if (!quoted.every((id) => current.has(id))) return false;
  const used = [...sources.documents.map((d) => d.versionId), ...quoted];
  const { marks } = await textMarks(trx, organizationId, used);
  return used.every((id) => marks.get(id) === texts.get(id));
}

/** Everything a snapshot's hash covers (EVL-D8), as its rows hold it: the hash is of this, whether it is being written or read back. */
export type SnapshotContent = {
  evaluationId: string;
  revision: { caseId: string; revisionId: string; contentSha256: string };
  ruleset: { runId: string; version: string; sha256: string } | null;
  failedRules: unknown;
  corpusRelease: { id: string; number: number; manifestSha256: string; embeddingProfile: string };
  libraryEmbeddingProfile: string;
  retrieval: { version: string; params: unknown };
  sources: unknown;
  queries: unknown;
  embeddingCallIds: readonly string[];
  pseudonymization: unknown;
  language: string;
  factsText: string;
  rulesText: string;
  contextTruncated: boolean;
  partialDocuments: readonly string[];
  omittedDocuments: readonly string[];
  inputSha256: string;
  tokens: unknown;
  requestBytes: number;
  frozenAt: Date;
  /** In handle order. */
  passages: readonly ContextPassage[];
};

/** A snapshot's `snapshot_sha256`: the SHA-256 of its RFC 8785 form, the two sent texts and each passage by their own hash. */
export function snapshotSha256({ factsText, rulesText, frozenAt, passages, ...rest }: SnapshotContent): string {
  return sha256Hex(
    canonicalJson({
      ...rest,
      factsSha256: sha256Hex(factsText),
      rulesSha256: sha256Hex(rulesText),
      frozenAt: frozenAt.toISOString(),
      passages: passages.map((p) => ({ handle: p.handle, sha256: passageHash(p) })),
    }),
  );
}

/** Writes a snapshot with its hash and its passages in the caller's transaction, and gives each passage's id by its handle. */
export async function writeSnapshot(trx: Trx, organizationId: string, s: SnapshotContent): Promise<Map<string, string>> {
  const snapshotId = randomUUID();
  await trx
    .insertInto('snapshots')
    .values({
      id: snapshotId,
      organization_id: organizationId,
      evaluation_id: s.evaluationId,
      frozen_at: s.frozenAt,
      failed_rules: JSON.stringify(s.failedRules),
      corpus_release_id: s.corpusRelease.id,
      corpus_release_number: s.corpusRelease.number,
      corpus_manifest_sha256: s.corpusRelease.manifestSha256,
      corpus_embedding_profile: s.corpusRelease.embeddingProfile,
      library_embedding_profile: s.libraryEmbeddingProfile,
      retrieval_version: s.retrieval.version,
      retrieval_params: JSON.stringify(s.retrieval.params),
      sources: JSON.stringify(s.sources),
      queries: JSON.stringify(s.queries),
      embedding_call_ids: [...s.embeddingCallIds],
      pseudonymization: JSON.stringify(s.pseudonymization),
      language: s.language,
      facts_sent: s.factsText,
      rules_sent: s.rulesText,
      context_truncated: s.contextTruncated,
      partial_documents: [...s.partialDocuments],
      omitted_documents: [...s.omittedDocuments],
      tokens: JSON.stringify(s.tokens),
      request_bytes: s.requestBytes,
      input_sha256: s.inputSha256,
      snapshot_sha256: snapshotSha256(s),
    })
    .execute();
  const ids = new Map(s.passages.map((p) => [p.handle, randomUUID() as string]));
  // Batches stay far below Postgres' 65 535 parameters.
  for (let i = 0; i < s.passages.length; i += 500) {
    await trx
      .insertInto('passages')
      .values(
        s.passages.slice(i, i + 500).map((p) => ({
          id: ids.get(p.handle) as string,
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
  return ids;
}

/** Writes the snapshot of one evaluation and its passages, with both texts and their hashes, in the caller's transaction. */
export async function freeze(trx: Trx, organizationId: string, evaluationId: string, retrieved: Retrieved): Promise<void> {
  const { context, release, vectors, sources, pseudonymization } = retrieved;
  const { revision, queries } = retrieved.prepared;
  await writeSnapshot(trx, organizationId, {
    evaluationId,
    revision: { caseId: revision.caseId, revisionId: revision.revisionId, contentSha256: revision.contentSha256 },
    ruleset: revision.ruleRun ? { runId: revision.ruleRun.id, version: revision.ruleRun.rulesetVersion, sha256: revision.ruleRun.rulesetSha256 } : null,
    failedRules: context.failedRules,
    corpusRelease: { id: release.id, number: release.number, manifestSha256: release.manifestSha256, embeddingProfile: release.embeddingProfile },
    libraryEmbeddingProfile: EMBEDDING_PROFILE,
    retrieval: { version: RETRIEVAL_VERSION, params: RETRIEVAL_PARAMS },
    sources,
    queries,
    embeddingCallIds: vectors.callIds,
    pseudonymization,
    language: context.language,
    factsText: context.factsText,
    rulesText: context.rulesText,
    contextTruncated: context.contextTruncated,
    partialDocuments: context.partialDocuments,
    omittedDocuments: context.omittedDocuments,
    inputSha256: clearInputSha256(context),
    tokens: context.tokens,
    requestBytes: context.requestBytes,
    frozenAt: now(),
    passages: context.passages,
  });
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
    documents: promptDocuments((row.sources as unknown as { documents: (Omit<LinkedSource, 'pagesWithoutText'> & Partial<LinkedSource>)[] }).documents, row.partial_documents, row.omitted_documents),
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