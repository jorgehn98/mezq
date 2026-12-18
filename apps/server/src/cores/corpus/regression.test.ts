import { describe, expect, it } from 'vitest';
import { hasAnchor, regressionSha256, V1_REGRESSION } from './regression.ts';
import { V1_SOURCES } from './v1-sources.ts';

describe('hasAnchor', () => {
  const hit = (sectionPath: string[], content = 'Text.') => ({ sectionPath, content });

  it.each([
    [hit(['4 General Quality Risk Management Process', '4.3 Risk Assessment']), '4.3', true],
    [hit(['CHAPTER IV', 'Article 51']), 'Article 51', true],
    [hit(['Chapter 1 Pharmaceutical Quality System'], 'Principle text.\n\n1.4 The pharmaceutical quality system should ensure that:'), '1.4', true],
    [hit(['Chapter 1 Pharmaceutical Quality System'], 'Principle text.\n\n1.4(xiv) An appropriate level of root cause analysis'), '1.4', true],
    [hit(['4.31 Something']), '4.3', false],
    [hit(['4.3.1 Detail']), '4.3', false],
    [hit(['Article 510']), 'Article 51', false],
    [hit(['Chapter 1'], 'As set out in 1.4 above.'), '1.4', false],
  ])('%j carries %s: %s', (h, anchor, expected) => {
    expect(hasAnchor(h, anchor)).toBe(expected);
  });
});

describe('the V1 query set', () => {
  it('asks only about sources of the V1 manifest, and its hash changes with any question', () => {
    const codes = new Set(V1_SOURCES.map((s) => s.code));
    expect(V1_REGRESSION.filter((q) => !codes.has(q.source))).toEqual([]);
    expect(regressionSha256(V1_REGRESSION)).not.toBe(regressionSha256([...V1_REGRESSION.slice(1)]));
  });
});