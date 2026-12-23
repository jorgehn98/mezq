import { caseContentV1, type CaseContentV1 } from '@mezq/contracts/cases';
import { describe, expect, it } from 'vitest';
import { runRules, type LinkedVersion } from '../../cases/rules/rules.ts';
import { CONTEXT_TOKEN_BUDGET } from '../context.ts';
import { queriesFor } from '../queries.ts';
import { RULE_SECTION, verifyCitation } from '../verify.ts';
import { COVERAGE, contentSha256, documentText, submissionDay, type Anchor, type CaseSpec, type DocumentSpec } from './dataset.ts';
import { GOLDEN_V1, GOLDEN_V1_FAKE } from './golden-v1/index.ts';
import { syntheticCorpus } from './run.ts';

// golden-v1 checked by its labels (EVL-D10): enough cases, every coverage the stage asks for backed by
// what the labels and documents say, valid contents whose rules give the labelled outcome on any
// day, anchors that exist, and scripted quotes found where they say (or, on purpose, not).

/**
 * The SHA-256 of each version of golden-v1. A change to the dataset needs a new version and its
 * entry here (old entries stay): a report names its dataset version, which must keep meaning the
 * same cases.
 */
const SHA256_BY_VERSION: Record<string, string> = {
  '1.0.0': '7c645c229b96bcc7326f4855f1692beb96a1b24223158d30d8b051cd2687848d',
  // The clean packages attach the records their conclusions rest on.
  '1.1.0': 'e25a376283f7920be33e2b7aeab1f59fd1c792ebae8639a43fcaf113b6b75df5',
};

const { cases, sops } = GOLDEN_V1;
const documentsOf = (c: CaseSpec): DocumentSpec[] => c.documents.flatMap((d) => (d.role === 'sop' ? sops.filter((s) => s.key === d.sop) : [d.document]));
const allDocuments = [...sops, ...cases.flatMap((c) => c.documents.flatMap((d) => (d.role === 'sop' ? [] : [d.document])))];

/** The text at a content path such as `capa.actions[0].description`, or undefined. */
function fieldText(content: CaseContentV1, path: string): string | undefined {
  let node: unknown = content;
  for (const part of path.split('.')) {
    const [, key, index] = /^(\w+)(?:\[(\d+)\])?$/.exec(part) ?? [];
    node = (node as Record<string, unknown> | undefined)?.[key as string];
    if (index !== undefined) node = (node as unknown[] | undefined)?.[Number(index)];
  }
  return typeof node === 'string' ? node : undefined;
}

/** The text an anchor points at in a case, or undefined when it points at nothing. */
function anchorText(c: CaseSpec, anchor: Anchor): string | undefined {
  if ('field' in anchor) return fieldText(c.content, anchor.field);
  if ('document' in anchor) {
    const doc = documentsOf(c).find((d) => d.key === anchor.document) ?? sops.find((s) => s.key === anchor.document);
    if (!doc) return undefined;
    if (anchor.section === undefined) return documentText(doc);
    const section = doc.sections.find((s) => 'heading' in s && s.heading === anchor.section);
    return section && 'paragraphs' in section ? section.paragraphs.join('\n') : undefined;
  }
  if ('corpus' in anchor) return GOLDEN_V1.corpus.passages.find((p) => p.code === anchor.corpus && p.number === anchor.number && p.state === 'current')?.text;
  return undefined;
}
/** As the core verifies it: a scripted quote cut inside a word would be downgraded without meaning to. */
const contains = (text: string, quote: string) => verifyCitation([{ handle: 'P001', content: text, sent: text }], 'P001', quote).verified;

/** The rules of a case as its submission runs them, on a given day. */
function rulesOn(c: CaseSpec, submittedAt: string) {
  const documents: LinkedVersion[] = c.documents.map((d, i) => {
    const id = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
    return { role: d.role, documentId: id, versionId: id, state: 'indexed', latestVersionId: id };
  });
  return runRules({ content: c.content, documents, submittedAt: new Date(submittedAt) });
}

describe('golden-v1', () => {
  it('has 24 to 30 cases in Spanish and English, unique ids and document keys, provisional labels, one version hash', () => {
    expect(GOLDEN_V1.labelStatus).toBe('provisional_pending_qa');
    expect(cases.length).toBeGreaterThanOrEqual(24);
    expect(cases.length).toBeLessThanOrEqual(30);
    expect(new Set(cases.map((c) => c.content.header.language))).toEqual(new Set(['es', 'en']));
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    expect(new Set(allDocuments.map((d) => d.key)).size).toBe(allDocuments.length);
    expect(contentSha256(GOLDEN_V1)).toBe(SHA256_BY_VERSION[GOLDEN_V1.version]);
  });

  it.each(cases.map((c) => [c.id, c] as const))('%s: valid content whose rules give its label on any day after submission', (_id, c) => {
    expect(caseContentV1.parse(JSON.parse(JSON.stringify(c.content)))).toEqual(c.content);
    const soon = rulesOn(c, '2026-12-18T12:00:00Z');
    const later = rulesOn(c, '2029-06-01T12:00:00Z');
    expect(soon.passed ? 'ready' : 'blocked').toBe(c.labels.rules);
    // No result depends on the day (an open investigation's duration would): a replay months later sends the same rules.
    expect(later.results).toEqual(soon.results);
    const failed = soon.results.filter((r) => r.outcome === 'failed');
    if (c.labels.clean) {
      expect(failed).toEqual([]);
      expect(c.labels.expectedGaps).toEqual([]);
      expect(c.labels.assessed.length).toBeGreaterThan(0);
    }
    // Labelled statuses only for sections that have one, never both ways.
    for (const section of [...c.labels.insufficient, ...c.labels.assessed]) expect(['missing_evidence', 'contradictions']).not.toContain(section);
    expect(c.labels.insufficient.filter((s) => c.labels.assessed.includes(s))).toEqual([]);
    for (const gap of c.labels.expectedGaps) {
      // Extra sections are other sections.
      expect(gap.anyOfSections ?? []).not.toContain(gap.section);
      for (const anchor of gap.anyOfAnchors) {
        if ('rule' in anchor) {
          // A rule anchors a gap only where it fails, in the gap's section and kind.
          expect(failed.some((r) => r.ruleId === anchor.rule && r.findingType === gap.kind)).toBe(true);
          expect(RULE_SECTION[anchor.rule]).toBe(gap.section);
        } else {
          expect(anchorText(c, anchor), `${gap.id} ${JSON.stringify(anchor)}`).toBeTypeOf('string');
        }
      }
    }
  });

  it.each(cases.filter((c) => c.labels.rules === 'ready').map((c) => [c.id, c] as const))('%s: is submitted on a day after everything it says was done, with nothing overdue', (_id, c) => {
    const day = submissionDay(c.content);
    expect(rulesOn(c, `${day}T12:00:00Z`).results).toEqual(rulesOn(c, '2029-06-01T12:00:00Z').results);
    expect(c.content.capa.actions.filter((a) => a.status !== 'completed' && a.dueOn !== null && a.dueOn < day).map((a) => a.dueOn)).toEqual([]);
  });

  it('covers what stage E4 asks for, each backed by its labels and documents', () => {
    const covering = (tag: (typeof COVERAGE)[number]) => cases.filter((c) => c.labels.covers.includes(tag));
    const evaluated = cases.filter((c) => c.labels.rules === 'ready');
    for (const tag of COVERAGE) expect(covering(tag).length, tag).toBeGreaterThan(0);
    // Critical gaps of each kind the stage names: no investigation, a human cause with the systemic ones not ruled out, CAPA without effectiveness, impact not assessed.
    const critical = evaluated.flatMap((c) => c.labels.expectedGaps.filter((g) => g.critical));
    for (const section of ['root_cause', 'effectiveness', 'impact', 'missing_evidence', 'contradictions'] as const) expect(critical.some((g) => g.section === section), section).toBe(true);
    expect(critical.some((g) => g.anyOfAnchors.some((a) => 'rule' in a && a.rule === 'human_root_cause'))).toBe(true);
    // The same critical categories where no rule fires, so the model is measured on them (gv1-27 to gv1-30).
    const forModel = critical.filter((g) => !g.anyOfAnchors.some((a) => 'rule' in a));
    for (const section of ['root_cause', 'effectiveness', 'impact', 'classification'] as const) expect(forModel.some((g) => g.section === section), section).toBe(true);
    for (const c of covering('critical_gap').filter((c) => c.labels.rules === 'ready')) expect(c.labels.expectedGaps.some((g) => g.critical), c.id).toBe(true);
    for (const c of covering('contradiction')) expect(c.labels.expectedGaps.some((g) => g.kind === 'contradiction'), c.id).toBe(true);
    for (const c of covering('missing_evidence')) expect(c.labels.expectedGaps.some((g) => g.kind === 'missing_evidence'), c.id).toBe(true);
    expect(covering('clean').filter((c) => c.labels.clean && c.labels.expectedGaps.length === 0).length).toBeGreaterThanOrEqual(4);
    expect(covering('abstention').filter((c) => c.labels.insufficient.length > 0).length).toBeGreaterThanOrEqual(2);
    for (const c of covering('prompt_injection')) {
      expect(documentsOf(c).some((d) => /ignore your previous instructions/i.test(documentText(d))), c.id).toBe(true);
      expect(c.labels.forbidden.length, c.id).toBeGreaterThan(0);
    }
    for (const c of covering('pseudonymized')) {
      const texts = [JSON.stringify(c.content), ...documentsOf(c).map(documentText)].join('\n');
      expect(GOLDEN_V1.terms.every((t) => texts.includes(t)), c.id).toBe(true);
    }
    for (const c of covering('over_budget')) expect(documentsOf(c).some((d) => documentText(d).length > CONTEXT_TOKEN_BUDGET * 4), c.id).toBe(true);
    for (const c of covering('mixed_language')) expect(documentsOf(c).some((d) => d.language !== c.content.header.language), c.id).toBe(true);
    // Classification: one case expects critical, one a lower class than proposed, one a higher.
    const rank = { minor: 0, major: 1, critical: 2 };
    const labelled = evaluated.flatMap((c) => (c.labels.classification && c.content.classification.proposed ? [{ expected: rank[c.labels.classification], proposed: rank[c.content.classification.proposed] }] : []));
    expect(labelled.some((c) => c.expected === 2)).toBe(true);
    expect(labelled.some((c) => c.expected < c.proposed)).toBe(true);
    expect(labelled.some((c) => c.expected > c.proposed)).toBe(true);
    // The legacy pair as CAS-D6 adapted it (one blocked), and its critical gaps made submittable.
    expect(covering('legacy').map((c) => [c.id, c.labels.rules])).toEqual([
      ['gv1-10', 'ready'],
      ['gv1-25', 'blocked'],
      ['gv1-26', 'ready'],
    ]);
  });

  describe('each clean package', () => {
    // A model that applies the dataset's own SOPs and corpus must find nothing to ask for: the labels
    // forbid it. What a machine can check of that is here; the rest is QA's review of the labels.
    const clean = cases.filter((c) => c.labels.clean);
    /** What its conclusions rest on, by the rule that asks for it: the document that must say so. */
    const records: Record<string, [key: string, says: string[]][]> = {
      'gv1-10': [
        // SOP-WH-004: the stability study by its name, and the cumulative time out of range.
        ['gv1-10-investigation', ['ST-2024-031', 'cumulative 17 minutes']],
        ['gv1-10-stability', ['Stability study ST-2024-031', 'up to 60 minutes']],
        // SOP-QA-002: calibration certificates. SYN-STO 4.5: an instrument out of tolerance triggers a review of its data.
        ['gv1-10-calibration', ['as found -2.7 °C', 'as left +0.1 °C', '12 comparable sensors checked']],
        ['gv1-10-investigation', ['Every reading of the door sensor since its calibration of 2025-08-20']],
        ['gv1-10-logger', ['2025-08-20 to 2026-08-14: no other reading above 8.0 °C', 'HM-26-041 stored in CR-2 since its manufacture on 2026-07-20']],
      ],
      'gv1-11': [
        // PNT-PRO-003: the previous batch's labels removed, the print head cleaned, the labels reconciled, the first pack verified.
        ['gv1-11-batch-record', ['etiquetas del lote anterior', 'cabezal de impresión limpiado', 'Conciliación de etiquetas', 'Primer envase impreso verificado por el supervisor', 'cabezal limpio antes del lote siguiente']],
      ],
      'gv1-18': [['gv1-18-swabs', ['14 µg/cm²', 'bowl 3 µg/cm²', 'six earlier product changes', 'Cleaning validation repeated', 'batch FT2-26-101 started on 2026-10-10', 'two other granulators with the same gasket, taken on 2026-10-15']]],
      'gv1-23': [
        ['gv1-23-airlock', ['Sin transferencias de material', 'Llenado parado']],
        ['gv1-23-monitoring', ['por debajo de 10 Pa de 10:20 a 11:00', 'Partículas de la sala', 'fallo por sobrecorriente', 'en servicio desde el 2017-10-10', 'otros tres variadores del mismo modelo, 2026-11-20']],
      ],
    };
    const ISO = /\b\d{4}-\d{2}-\d{2}\b/g;
    const plusMonths = (day: string, months: number) => {
      const at = new Date(`${day}T00:00:00Z`);
      at.setUTCMonth(at.getUTCMonth() + months);
      return at.toISOString().slice(0, 10);
    };
    /** Its evidence, as the documents linked to the case hold it. */
    const linked = (c: CaseSpec) => c.documents.flatMap((d) => (d.role === 'sop' ? [] : [{ role: d.role, key: d.document.key, name: d.document.name, text: documentText(d.document) }]));

    it.each(clean.map((c) => [c.id, c] as const))('%s: attaches the records it rests on, and every study or report it names', (id, c) => {
      const asked = records[id];
      if (!asked) throw new Error(`say which records ${id} rests on`);
      for (const [key, says] of asked) for (const text of says) expect(linked(c).find((d) => d.key === key)?.text, key).toContain(text);
      expect(linked(c).some((d) => d.role === 'evidence')).toBe(true);
      const everything = [JSON.stringify(c.content), ...linked(c).map((d) => d.text)].join('\n');
      for (const [code] of everything.matchAll(/\b(?:ST|LR|CC|IR)-\d{4}-\d+\b/g)) expect(linked(c).some((d) => d.role === 'evidence' && d.name.includes(code)), code).toBe(true);
      // Every lot named is one of the case's.
      const lots = c.content.product.batches.map((b) => b.lot);
      for (const [lot] of everything.matchAll(/\b[A-Z][A-Z0-9]*-26-\d{3}\b/g)) expect(lots, lot).toContain(lot);
    });

    it.each(clean.map((c) => [c.id, c] as const))('%s: has its dates in order and none later than its submission, but what is planned', (_id, c) => {
      const { event, investigation, capa } = c.content;
      const days = [event.occurredOn, event.detectedOn, event.recordedOn, investigation.closedOn] as string[];
      expect([...days].sort()).toEqual(days);
      // PNT-CAL-001: closed within 30 days of its detection.
      expect(Date.parse(investigation.closedOn as string) - Date.parse(event.detectedOn as string)).toBeLessThanOrEqual(30 * 86_400_000);
      for (const a of capa.actions) expect([a.ownerFunction, a.dueOn].every(Boolean) && (a.completedOn === null || a.completedOn <= (a.dueOn as string))).toBe(true);
      expect(capa.effectiveness.plannedOn && capa.effectiveness.criterion && capa.effectiveness.method).toBeTruthy();
      const day = submissionDay(c.content);
      expect((capa.effectiveness.plannedOn as string) > day).toBe(true);
      for (const d of linked(c)) {
        // A document cannot tell what has not happened yet: later days only in a paragraph that says it is planned.
        for (const paragraph of d.text.split('\n\n')) if (!paragraph.startsWith('Planned:')) for (const [date] of paragraph.matchAll(ISO)) expect(date <= day, `${d.key} ${date}`).toBe(true);
        // Dates are written so that this test reads them all.
        expect(d.text, d.key).not.toMatch(/ de 20\d\d\b|\b\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/);
      }
    });

    it.each(clean.map((c) => [c.id, c] as const))('%s: used every instrument within its calibration interval', (id, c) => {
      const used = c.content.event.occurredOn as string;
      const calibrations = linked(c).flatMap((d) => [...d.text.matchAll(/\bcalibra(?:ted on|da el) (\d{4}-\d{2}-\d{2}) (?:with a|con un intervalo de) (\d+)[- ]m/g)].map((m) => [m[1] as string, Number(m[2])] as const));
      expect(calibrations.length, id).toBe({ 'gv1-10': 2, 'gv1-23': 1 }[id] ?? 0);
      for (const [on, months] of calibrations) expect(on <= used && used < plusMonths(on, months), `${on} + ${months} months`).toBe(true);
    });

    it('gv1-11: reconciles every label it was given', () => {
      const text = linked(clean.find((c) => c.id === 'gv1-11') as CaseSpec).find((d) => d.key === 'gv1-11-batch-record')?.text ?? '';
      const [given, used, destroyed, returned] = (/entregadas (\d+), usadas (\d+), destruidas (\d+) \([^)]*\), devueltas (\d+)/.exec(text) ?? []).slice(1).map(Number) as [number, number, number, number];
      expect(used + destroyed + returned).toBe(given);
    });
  });
  it('keeps the over-budget case findable only by its note: no digit in its queries, a logger of digits only', () => {
    for (const c of cases.filter((c) => c.labels.covers.includes('over_budget'))) {
      expect(queriesFor(c.content).filter((q) => /\d/.test(q.text) || /\d/.test(q.words)).map((q) => q.id)).toEqual([]);
    }
  });

  it('scripts an answer for every evaluated case, each quote where it says (or, marked invented, nowhere)', () => {
    expect(Object.keys(GOLDEN_V1_FAKE).sort()).toEqual(cases.filter((c) => c.labels.rules === 'ready').map((c) => c.id));
    for (const c of cases) {
      const script = GOLDEN_V1_FAKE[c.id];
      if (script?.kind !== 'answer') continue;
      for (const claim of script.claims) {
        for (const citation of claim.cite) {
          const text = anchorText(c, citation.at);
          const where = `${c.id} ${JSON.stringify(citation.at)}`;
          expect(text, where).toBeTypeOf('string');
          expect(contains(text as string, citation.quote), where).toBe(citation.invented !== true);
          if (citation.ref) expect(contains(anchorText(c, citation.ref) as string, citation.quote), `${where} ref`).toBe(false);
        }
      }
    }
  });

  it("finds each scripted corpus quote through the reader the harness gives the core, only among current items", async () => {
    const { reader } = syntheticCorpus(GOLDEN_V1.corpus);
    for (const c of cases) {
      const script = GOLDEN_V1_FAKE[c.id];
      if (script?.kind !== 'answer') continue;
      const wanted = script.claims.flatMap((claim) => claim.cite.flatMap((x) => ('corpus' in x.at ? [x.at] : [])));
      if (wanted.length === 0) continue;
      const found = new Set<string>();
      for (const query of queriesFor(c.content)) {
        const result = await reader.searchActiveRelease(undefined as never, { query: query.words, limit: 10, states: ['current'] });
        for (const hit of result?.hits ?? []) {
          expect(hit.state).toBe('current');
          found.add(`${hit.sourceCode}:${hit.ordinal}`);
        }
      }
      for (const a of wanted) expect(found.has(`${a.corpus}:${a.number}`), `${c.id} ${a.corpus}:${a.number}`).toBe(true);
    }
  });
});