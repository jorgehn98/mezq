import { IN_PROGRESS_STATES, type DocumentDetail, type DocumentSummary, type VersionView } from '@mezq/contracts/documents';
import type { Page } from '@mezq/contracts/orgs';
import { api, query } from '../api.ts';

/*
 * The library's reads (DOC-D6). They refresh on their own while a version moves through the
 * pipeline, so every one is sent as a poll (POLL_HEADER): reading the library is never activity, and
 * a session left open on it still ends after its inactivity time (IDN-D4).
 */

export const listDocuments = (slug: string, params: { q?: string; cursor?: string; limit?: number }) =>
  api<Page<DocumentSummary>>(`/api/orgs/${slug}/documents${query(params)}`, { poll: true });

export const readDocument = (slug: string, documentId: string) => api<DocumentDetail>(`/api/orgs/${slug}/documents/${encodeURIComponent(documentId)}`, { poll: true });

/** First wait between refreshes, and the longest one. */
export const POLL_FIRST_MS = 2_000;
export const POLL_MAX_MS = 30_000;

/** What a page remembers between refreshes: the states last seen and how many refreshes found them unchanged. */
export interface PollMemory {
  seen?: string;
  unchanged: number;
}

/**
 * The wait before the next refresh: none while no shown version is moving (a `clean` one is: its
 * extraction is queued), POLL_FIRST_MS after a change, and twice as long after each refresh that changed
 * nothing, up to POLL_MAX_MS.
 */
export function nextPoll(memory: PollMemory, versions: readonly Pick<VersionView, 'id' | 'state'>[]): number | false {
  const moving = versions.filter((v) => IN_PROGRESS_STATES.includes(v.state));
  if (moving.length === 0) {
    memory.seen = undefined;
    memory.unchanged = 0;
    return false;
  }
  const seen = moving
    .map((v) => `${v.id}:${v.state}`)
    .sort()
    .join(',');
  memory.unchanged = seen === memory.seen ? memory.unchanged + 1 : 0;
  memory.seen = seen;
  return Math.min(POLL_MAX_MS, POLL_FIRST_MS * 2 ** memory.unchanged);
}