import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';

/**
 * The retrieval regression (CRP-D6): questions whose answer must come back, within the first
 * TOP_K hits of the release's hybrid search, from a known anchor of a known source. A release is
 * activated only after every question of its sources passes, and every source of the release has at
 * least one question: a source whose text came out wrong (no headings, scrambled pages) fails here
 * instead of in an evaluation. The set is code, reviewed like code; a run records its hash.
 */

export interface RegressionQuery {
  /** The source's code (corpus.sources.code). */
  source: string;
  query: string;
  /** The heading (`Article 51`, `4.3`) or numbered paragraph (`1.4`) the answer sits under. */
  anchor: string;
}

/** Hits of each question in which its anchor must appear. */
export const TOP_K = 5;

/**
 * Questions for the V1 sources (CRP-D7), written from the structure of each text; each one must be
 * confirmed against the loaded text before its release is activated, and every V1 source needs at
 * least one before it can be part of an active release (docs/guides/corpus.md).
 */
export const V1_REGRESSION: readonly RegressionQuery[] = [
  { source: 'dir-2001-83-consolidated', query: 'qualified person certifies that each batch was manufactured and checked', anchor: 'Article 51' },
  { source: 'eudralex-v4-ch1', query: 'root cause analysis applied during the investigation of deviations', anchor: '1.4' },
  { source: 'ich-q9-r1', query: 'risk assessment: identification of hazards and analysis and evaluation of risks', anchor: '4.3' },
  { source: 'ich-q10', query: 'corrective action and preventive action system resulting from complaints, deviations and audits', anchor: '3.2.2' },
];

/** The hash a run records, so a run of an older set never allows an activation. */
export const regressionSha256 = (queries: readonly RegressionQuery[]): string => sha256Hex(canonicalJson(queries.map((q) => ({ ...q }))));

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether a hit carries `anchor`: a heading on its section path that starts with it (`4.3 Risk
 * Assessment`, `Article 51`), or one of its blocks that starts with it (`1.4 The pharmaceutical
 * quality system…`), as a whole token in both cases (`4.3` is not `4.31`).
 */
export function hasAnchor(hit: { sectionPath: readonly string[]; content: string }, anchor: string): boolean {
  const token = new RegExp(`^${escape(anchor.trim())}(?![\\p{L}\\p{N}]|\\.\\d)`, 'iu');
  return hit.sectionPath.some((heading) => token.test(heading.trim())) || hit.content.split(/\n\n/).some((block) => token.test(block.trim()));
}