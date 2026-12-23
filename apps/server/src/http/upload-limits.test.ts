import { expect, it } from 'vitest';
import { RECEIVE_TIMEOUT_MS as CORPUS_RECEIVE_MS } from '../cores/corpus/index.ts';
import { RECEIVE_TIMEOUT_MS } from '../cores/documents/index.ts';
import { SERVER_LIMITS } from './lifecycle.ts';

it('an upload ends its own receipt, saying why, before the server or the edge (5 minutes) cut it', () => {
  expect(SERVER_LIMITS.requestTimeout).toBe(300_000);
  // Half a minute left to answer in.
  expect(Math.max(RECEIVE_TIMEOUT_MS, CORPUS_RECEIVE_MS)).toBeLessThanOrEqual(SERVER_LIMITS.requestTimeout - 30_000);
});
