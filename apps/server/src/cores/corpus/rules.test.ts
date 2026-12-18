import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { dayOf, manifestOf, nextChange, startOfDay, stateOn, type ManifestItem } from './rules.ts';

const final = (effectiveFrom: string, effectiveTo: string | null = null) => ({ draft: false, effectiveFrom, effectiveTo });

describe('stateOn', () => {
  it.each([
    ['a draft, whatever its dates', { draft: true, effectiveFrom: '2020-01-01', effectiveTo: null }, '2026-12-18', 'draft'],
    ['before its start', final('2028-12-24'), '2026-12-18', 'adopted_future'],
    ['on its first day', final('2028-12-24'), '2028-12-24', 'current'],
    ['on its last day before the end', final('2005-01-01', '2028-12-24'), '2028-12-23', 'current'],
    ['from its end on', final('2005-01-01', '2028-12-24'), '2028-12-24', 'superseded'],
  ] as const)('%s', (_, dates, day, state) => {
    expect(stateOn(dates, day)).toBe(state);
  });
});

describe('the days of the corpus', () => {
  it('are Brussels days, in winter and in summer (CET/CEST)', () => {
    expect(dayOf(new Date('2026-12-31T22:59:59Z'))).toBe('2026-12-31');
    expect(dayOf(new Date('2026-12-31T23:00:00Z'))).toBe('2027-01-01');
    expect(dayOf(new Date('2026-06-30T21:59:59Z'))).toBe('2026-06-30');
    expect(dayOf(new Date('2026-06-30T22:00:00Z'))).toBe('2026-07-01');
    expect(startOfDay('2028-12-24').toISOString()).toBe('2028-12-23T23:00:00.000Z');
    expect(startOfDay('2026-07-01').toISOString()).toBe('2026-06-30T22:00:00.000Z');
    // The day summer time starts at 02:00, midnight is still CET.
    expect(startOfDay('2027-03-28').toISOString()).toBe('2027-03-27T23:00:00.000Z');
  });
});

describe('nextChange', () => {
  it('is the nearest start or end after the day, drafts aside', () => {
    const versions = [final('2005-01-01', '2028-12-24'), final('2028-12-24'), final('2027-03-01'), { draft: true, effectiveFrom: '2026-12-20', effectiveTo: null }];
    expect(nextChange(versions, '2026-12-18')).toBe('2027-03-01');
    expect(nextChange(versions, '2027-03-01')).toBe('2028-12-24');
    expect(nextChange(versions, '2028-12-24')).toBeNull();
  });
});

describe('manifestOf', () => {
  const item = (code: string, id: string): ManifestItem => ({
    source: { code, title: 'T', publisher: 'ich', licence: 'ich-reuse', attribution: '© ICH', anchorProfile: 'ich-decimal' },
    version: { id, edition: 'E', language: 'en', revision: 1, url: 'https://database.ich.org/x.pdf', draft: false, effectiveFrom: '2023-07-26', effectiveTo: null, sha256: 'a'.repeat(64), contentSha256: 'b'.repeat(64), pipelineVersion: 2, chunks: 3 },
    state: 'current',
  });

  it('orders the items by source and version, so the hash does not depend on how they were picked', () => {
    const base = { asOf: '2026-12-18', embeddingProfile: 'embedding-titan-v2-1024', pipelineVersion: 2 };
    const one = manifestOf({ ...base, items: [item('ich-q9-r1', '2'), item('ich-q10', '1'), item('ich-q9-r1', '1')] });
    const other = manifestOf({ ...base, items: [item('ich-q9-r1', '1'), item('ich-q10', '1'), item('ich-q9-r1', '2')] });
    expect(one.manifest.items.map((i) => `${i.source.code}/${i.version.id}`)).toEqual(['ich-q10/1', 'ich-q9-r1/1', 'ich-q9-r1/2']);
    expect(one.sha256).toBe(other.sha256);
  });

  it('hashes the RFC 8785 serialization', () => {
    const { sha256 } = manifestOf({ asOf: '2026-12-18', embeddingProfile: 'p', pipelineVersion: 2, items: [] });
    // Members sorted by key, no white space.
    const jcs = '{"asOf":"2026-12-18","embeddingProfile":"p","items":[],"pipelineVersion":2,"schema":1}';
    expect(sha256).toBe(createHash('sha256').update(jcs, 'utf8').digest('hex'));
  });
});