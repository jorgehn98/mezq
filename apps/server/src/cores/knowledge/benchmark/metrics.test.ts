import { describe, expect, it } from 'vitest';
import { PASSAGES, QUERIES } from './dataset.ts';
import { cosine, score } from './metrics.ts';

describe('the benchmark’s data', () => {
  it('answers every query with a passage that exists, and covers most passages', () => {
    const ids = new Set(PASSAGES.map((p) => p.id));
    expect(ids.size).toBe(PASSAGES.length);
    expect(QUERIES.every((q) => ids.has(q.answer))).toBe(true);
    expect(new Set(QUERIES.map((q) => q.answer)).size).toBe(QUERIES.length);
    expect(PASSAGES.length).toBeGreaterThan(QUERIES.length);
  });
});

describe('score', () => {
  it('measures recall at 1 and at 10 and the mean reciprocal rank by cosine similarity', () => {
    // Twelve passages along their own axes; queries near the first, the third and nowhere useful.
    const axis = (i: number) => Array.from({ length: 12 }, (_, j) => (j === i ? 1 : 0));
    const passages = new Map(Array.from({ length: 12 }, (_, i) => [`p${String(i).padStart(2, '0')}`, axis(i)] as const));
    const near = (i: number, other: number) => axis(i).map((x, j) => x + (j === other ? 0.9 : 0));
    const queries = [
      { vector: axis(0), answer: 'p00' }, // first
      { vector: near(5, 2), answer: 'p02' }, // second: p05 is nearer
      { vector: axis(11), answer: 'p00' }, // p11 first, then the ties at 0 by id: p00 second
    ];
    expect(score(passages, queries)).toEqual({ recallAt1: 1 / 3, recallAt10: 1, mrr: (1 + 1 / 2 + 1 / 2) / 3 });
  });

  it('gives a zero vector no similarity', () => {
    expect(cosine([0, 0], [1, 0])).toBe(0);
    expect(cosine([1, 1], [2, 2])).toBeCloseTo(1, 12);
  });
});