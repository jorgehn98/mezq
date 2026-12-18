import { POLL_HEADER } from '@mezq/contracts/auth';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listDocuments, nextPoll, POLL_FIRST_MS, POLL_MAX_MS, readDocument, type PollMemory } from './library.ts';

describe('the library’s reads', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('are polls, so a session left open on the library still ends after its inactivity time', async () => {
    const headers: Record<string, string>[] = [];
    vi.stubGlobal('fetch', (_: string, init: RequestInit) => {
      headers.push(init.headers as Record<string, string>);
      return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, nextCursor: null }), { status: 200, headers: { 'content-type': 'application/json' } }));
    });
    await listDocuments('lab', { limit: 50 });
    await readDocument('lab', '00000000-0000-4000-8000-000000000000');
    expect(headers.map((h) => h[POLL_HEADER])).toEqual(['1', '1']);
  });
});

describe('nextPoll', () => {
  const v = (id: string, state: 'scanning' | 'clean' | 'rejected' | 'uploading' | 'indexing' | 'indexed' | 'requires_ocr') => ({ id, state });

  it('waits longer each time nothing changed, up to the ceiling, and starts again after a change', () => {
    const memory: PollMemory = { unchanged: 0 };
    const waits = Array.from({ length: 6 }, () => nextPoll(memory, [v('a', 'scanning')]));
    expect(waits).toEqual([POLL_FIRST_MS, 4_000, 8_000, 16_000, POLL_MAX_MS, POLL_MAX_MS]);
    expect(nextPoll(memory, [v('a', 'scanning'), v('b', 'uploading')])).toBe(POLL_FIRST_MS);
  });

  it('keeps refreshing while a version waits for its extraction or is being indexed', () => {
    expect(nextPoll({ unchanged: 0 }, [v('a', 'clean'), v('b', 'rejected')])).toBe(POLL_FIRST_MS);
    expect(nextPoll({ unchanged: 0 }, [v('a', 'indexing')])).toBe(POLL_FIRST_MS);
  });

  it('stops when nothing shown is moving: indexed, without text, rejected', () => {
    const memory: PollMemory = { unchanged: 3 };
    expect(nextPoll(memory, [v('a', 'indexed'), v('b', 'rejected'), v('c', 'requires_ocr')])).toBe(false);
    expect(nextPoll(memory, [])).toBe(false);
  });
});