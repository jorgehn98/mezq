import type { RegulatoryState } from '@mezq/contracts/corpus';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';

/**
 * The corpus' rules that need no database (CRP-D4, CRP-D5): which regulatory state a version's dates
 * give on a day, when the next of those states changes, and a release's manifest with its hash.
 * Dates are calendar days, YYYY-MM-DD, compared as text (they sort as they read), in Brussels' time
 * (CET/CEST): an EU text applies from midnight there.
 */

/** The time zone of the corpus' days (CRP-D5). */
export const CORPUS_TIME_ZONE = 'Europe/Brussels';
const DAY = new Intl.DateTimeFormat('en-CA', { timeZone: CORPUS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
const HOUR = new Intl.DateTimeFormat('en-GB', { timeZone: CORPUS_TIME_ZONE, hour: '2-digit', hourCycle: 'h23' });

export interface VersionDates {
  draft: boolean;
  effectiveFrom: string | null;
  effectiveTo: string | null;
}

/**
 * The state of a version on `day`: a draft is always `draft`; a final version is `adopted_future`
 * before its start, `superseded` from its end on, and `current` between them.
 */
export function stateOn(dates: VersionDates, day: string): RegulatoryState {
  if (dates.draft || dates.effectiveFrom === null) return 'draft';
  if (dates.effectiveFrom > day) return 'adopted_future';
  if (dates.effectiveTo !== null && dates.effectiveTo <= day) return 'superseded';
  return 'current';
}

/** The first day after `day` on which any of these versions changes state, or null if none will. */
export function nextChange(versions: readonly VersionDates[], day: string): string | null {
  let next: string | null = null;
  for (const v of versions) {
    if (v.draft) continue;
    for (const d of [v.effectiveFrom, v.effectiveTo]) if (d !== null && d > day && (next === null || d < next)) next = d;
  }
  return next;
}

/** The calendar day of `at` in Brussels. */
export const dayOf = (at: Date): string => DAY.format(at);

/** The instant `day` starts in Brussels: 23:00 UTC the day before in winter, 22:00 in summer. */
export function startOfDay(day: string): Date {
  const utcMidnight = Date.parse(`${day}T00:00:00Z`);
  for (const hoursBefore of [1, 2]) {
    const at = new Date(utcMidnight - hoursBefore * 3_600_000);
    if (dayOf(at) === day && HOUR.format(at) === '00') return at;
  }
  throw new RangeError(`no midnight found for ${day}`);
}

/** One item of a manifest: the source, the exact version (its PDF and its text) and the state frozen for it. */
export interface ManifestItem {
  source: { code: string; title: string; publisher: string; licence: string; attribution: string; anchorProfile: string };
  version: VersionDates & { id: string; edition: string; language: string; revision: number; url: string; sha256: string; contentSha256: string; pipelineVersion: number; chunks: number };
  state: RegulatoryState;
}

export interface Manifest {
  schema: 1;
  asOf: string;
  embeddingProfile: string;
  pipelineVersion: number;
  items: ManifestItem[];
}

/**
 * A release's manifest in a fixed order (by source code, then version id) and the SHA-256 of its
 * RFC 8785 serialization: what an evaluation keeps to know exactly which texts, in which states, it
 * used (CRP-D4). The chunks themselves follow from each text's hash and the pipeline version (KNW-D4).
 */
export function manifestOf(input: Omit<Manifest, 'schema'>): { manifest: Manifest; sha256: string } {
  const items = [...input.items].sort((a, b) => (a.source.code === b.source.code ? (a.version.id < b.version.id ? -1 : 1) : a.source.code < b.source.code ? -1 : 1));
  const manifest: Manifest = { schema: 1, ...input, items };
  return { manifest, sha256: sha256Hex(canonicalJson(manifest)) };
}

/**
 * Whether a release already made is the one `planned` would make: the same versions, with the same
 * dates and texts, in the same states, whatever day each was built on (CRP-D5).
 */
export const sameRelease = (made: Manifest, planned: { manifest: Manifest; sha256: string }): boolean =>
  manifestOf({ ...made, asOf: planned.manifest.asOf }).sha256 === planned.sha256;