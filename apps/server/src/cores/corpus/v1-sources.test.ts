import { CORPUS_URL, createSourceRequest, createVersionRequest } from '@mezq/contracts/corpus';
import { describe, expect, it } from 'vitest';
import { V1_SOURCES } from './v1-sources.ts';

describe('the V1 manifest', () => {
  it('lists only sources the console would accept, under the licence of their publisher, none of PIC/S', () => {
    for (const s of V1_SOURCES) {
      expect(createSourceRequest.safeParse({ code: s.code, title: s.title, publisher: s.publisher, licence: s.licence, attribution: s.attribution, anchorProfile: s.anchorProfile }).success).toBe(true);
      const draft = s.state === 'draft';
      const version = { edition: s.edition, language: s.language, url: s.url, draft, effectiveFrom: draft ? null : (s.effectiveFrom ?? '2020-01-01'), effectiveTo: s.effectiveTo ?? null };
      expect(createVersionRequest.safeParse(version).success).toBe(true);
      expect(s.url).toMatch(CORPUS_URL);
      expect(`${s.code} ${s.title} ${s.url}`).not.toMatch(/pic\/?s|picscheme/i);
    }
  });

  it('marks ICH texts as modified and names the EMA edition they come from (CRP-D2)', () => {
    const ich = V1_SOURCES.filter((s) => s.publisher === 'ich');
    expect(ich.length).toBeGreaterThan(0);
    for (const s of ich) expect(s.attribution).toMatch(/© ICH.*modified.*EMA/);
  });

  it('names each source with one title and licence, whatever its versions', () => {
    const byCode = new Map<string, string>();
    for (const s of V1_SOURCES) {
      const key = `${s.title}|${s.publisher}|${s.anchorProfile}`;
      expect(byCode.get(s.code) ?? key).toBe(key);
      byCode.set(s.code, key);
    }
  });
});