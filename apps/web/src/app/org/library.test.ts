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

  /** The nth read of the list, answered or failed. */
  const read = (n: number, failed = 0) => ({ dataUpdatedAt: n, errorUpdatedAt: failed });

  it('waits longer each time nothing changed, up to the ceiling, and starts again after a change', () => {
    const memory: PollMemory = { unchanged: 0 };
    const waits = Array.from({ length: 6 }, (_, n) => nextPoll(memory, read(n + 1), [v('a', 'scanning')]));
    expect(waits).toEqual([POLL_FIRST_MS, 4_000, 8_000, 16_000, POLL_MAX_MS, POLL_MAX_MS]);
    expect(nextPoll(memory, read(7), [v('a', 'scanning'), v('b', 'uploading')])).toBe(POLL_FIRST_MS);
  });

  it('counts a read once, however many times the page asks for the wait meanwhile; a failed one counts too', () => {
    const memory: PollMemory = { unchanged: 0 };
    const ask = (n: number, failed?: number) => Array.from({ length: 5 }, () => nextPoll(memory, read(n, failed), [v('a', 'scanning')]));
    expect(ask(1)).toEqual(Array(5).fill(POLL_FIRST_MS));
    expect(ask(2)).toEqual(Array(5).fill(4_000));
    expect(ask(2, 3)).toEqual(Array(5).fill(8_000));
  });

  it('keeps refreshing while a version waits for its extraction or is being indexed', () => {
    expect(nextPoll({ unchanged: 0 }, read(1), [v('a', 'clean'), v('b', 'rejected')])).toBe(POLL_FIRST_MS);
    expect(nextPoll({ unchanged: 0 }, read(1), [v('a', 'indexing')])).toBe(POLL_FIRST_MS);
  });

  it('stops when nothing shown is moving: indexed, without text, rejected', () => {
    const memory: PollMemory = { unchanged: 3 };
    expect(nextPoll(memory, read(1), [v('a', 'indexed'), v('b', 'rejected'), v('c', 'requires_ocr')])).toBe(false);
    expect(nextPoll(memory, read(2), [])).toBe(false);
  });
});