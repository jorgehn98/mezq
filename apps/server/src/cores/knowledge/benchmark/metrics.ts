/** Cosine similarity of two vectors of the same length; 0 for a zero vector. */
export function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

export interface Scores {
  /** Share of queries whose answer is the first passage. */
  recallAt1: number;
  /** Share of queries whose answer is among the first ten passages (KNW-D6's measure). */
  recallAt10: number;
  /** Mean reciprocal rank of the answer. */
  mrr: number;
}

/**
 * How well query vectors find their answers among passage vectors, by cosine similarity (ties by
 * passage id, so the result is deterministic).
 */
export function score(passages: ReadonlyMap<string, readonly number[]>, queries: readonly { vector: readonly number[]; answer: string }[]): Scores {
  let at1 = 0;
  let at10 = 0;
  let reciprocal = 0;
  for (const query of queries) {
    const ranked = [...passages]
      .map(([id, vector]) => ({ id, similarity: cosine(query.vector, vector) }))
      .sort((x, y) => y.similarity - x.similarity || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
    const rank = ranked.findIndex((p) => p.id === query.answer) + 1;
    if (rank === 1) at1++;
    if (rank >= 1 && rank <= 10) at10++;
    if (rank >= 1) reciprocal += 1 / rank;
  }
  const n = queries.length || 1;
  return { recallAt1: at1 / n, recallAt10: at10 / n, mrr: reciprocal / n };
}