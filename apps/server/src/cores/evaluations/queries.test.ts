import { caseContentV1, type CaseContentV1 } from '@mezq/contracts/cases';
import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { SYNTHETIC_CASES } from '../cases/rules/fixtures.ts';
import { MAX_QUERY_LENGTH, queriesFor, RETRIEVAL_VERSION } from './queries.ts';

/**
 * What each retrieval version's queries are for the synthetic cases. A change to the templates moves
 * this hash: raise RETRIEVAL_VERSION and add its entry, never edit an old one (a snapshot names its
 * version, which has to keep meaning the same queries).
 */
const QUERIES_BY_VERSION: Record<string, string> = {
  'retrieval-1': 'c89107f3f58a6adee53d37df912d35d8c61deb3baca20d6803a9976570b86184',
  // The market query keeps the assessment before the lots, and each query carries the case's own words (`words`).
  'retrieval-2': '486c216b4767da499bd5547108d86894e75ab3b680d6e3399ad5fbdddc41be42',
};

describe('queriesFor', () => {
  it('gives the same queries for the same content, in every synthetic case', () => {
    for (const { input } of SYNTHETIC_CASES) {
      // A copy read back from JSON, as from the database, with its keys sorted (another order).
      const reordered = JSON.parse(canonicalJson(input.content)) as CaseContentV1;
      expect(queriesFor(reordered)).toEqual(queriesFor(input.content));
    }
  });

  it('pins the queries of the current retrieval version', () => {
    const all = SYNTHETIC_CASES.map((c) => ({ id: c.id, queries: queriesFor(c.input.content) }));
    expect(sha256Hex(canonicalJson(all)), `queries changed: raise RETRIEVAL_VERSION (${RETRIEVAL_VERSION})`).toBe(QUERIES_BY_VERSION[RETRIEVAL_VERSION]);
  });

  it('keeps every query within 1000 characters, with its hash', () => {
    for (const { input } of SYNTHETIC_CASES) {
      for (const q of queriesFor(input.content)) {
        expect(q.text.length).toBeGreaterThan(0);
        expect(q.text.length).toBeLessThanOrEqual(MAX_QUERY_LENGTH);
        expect(q.sha256).toBe(sha256Hex(q.text));
      }
    }
  });

  it('cuts a long field at a space before 1000 characters', () => {
    const description = `${'palabra '.repeat(200)}final`;
    const [event] = queriesFor(caseContentV1.parse({ header: { language: 'es', title: 'Excursión' }, event: { description } }));
    expect(event!.text.length).toBeLessThanOrEqual(MAX_QUERY_LENGTH);
    expect(event!.text.endsWith('palabra')).toBe(true);
    expect(event!.text.startsWith('desviación suceso deviation event: Excursión palabra')).toBe(true);
  });

  it('keeps the market action assessment with many batches: the lot numbers are what the cut leaves out', () => {
    const marketActionAssessment = 'Contaminación microbiana sin retirada: el riesgo para el paciente se evalúa con la autoridad.';
    const batches = Array.from({ length: 200 }, (_, i) => ({ lot: `LOT-2026-${1000 + i}`, status: i % 2 === 0 ? ('released' as const) : ('distributed' as const) }));
    const [market] = queriesFor(caseContentV1.parse({ header: { language: 'es' }, product: { nameOrCode: 'PF-210', batches, marketActionAssessment } }));
    expect(market!.text).toContain(`PF-210 liberado released distribuido distributed ${marketActionAssessment} LOT-2026-1000 LOT-2026-1001`);
    expect(market!.text.length).toBeLessThanOrEqual(MAX_QUERY_LENGTH);
    expect(market!.words.startsWith(`PF-210 ${marketActionAssessment} LOT-2026-1000`)).toBe(true);
    expect(market!.words.length).toBeLessThanOrEqual(MAX_QUERY_LENGTH);
  });

  it('gives full text only what the author wrote, not the template nor the words of a value', () => {
    const queries = queriesFor(
      caseContentV1.parse({
        header: { language: 'es', title: 'Fallo de EQ-114' },
        classification: { proposed: 'major' },
        impact: { quality: { answer: 'yes', notes: 'Dos lotes afectados.' } },
        investigation: { method: 'fmea', rootCauseCategory: 'human', rootCauseStatement: 'Error de lectura.' },
      }),
    );
    expect(queries.map((q) => [q.dimension, q.words])).toEqual([
      ['event', 'Fallo de EQ-114'],
      ['classification', 'Dos lotes afectados.'],
      ['root_cause', 'Error de lectura.'],
    ]);
    const onlyValues = queriesFor(caseContentV1.parse({ header: { language: 'es' }, classification: { proposed: 'major' } }));
    expect(onlyValues.map((q) => q.words)).toEqual(['']);
  });

  it('gives no query for a dimension without data', () => {
    expect(queriesFor(caseContentV1.parse({ header: { language: 'es' } }))).toEqual([]);
    const onlyEvent = queriesFor(caseContentV1.parse({ header: { language: 'en', title: 'Label misprint' }, product: { batches: [{ lot: 'L1', status: 'quarantine' }] } }));
    expect(onlyEvent.map((q) => q.dimension)).toEqual(['event']);
  });

  it('asks about the market only with released or distributed batches', () => {
    const content = (status: 'quarantine' | 'released' | 'distributed') =>
      caseContentV1.parse({ header: { language: 'en' }, product: { nameOrCode: 'PF-210', batches: [{ lot: 'PF210-1', status }] } });
    expect(queriesFor(content('quarantine'))).toEqual([]);
    const [market] = queriesFor(content('distributed'));
    expect(market).toMatchObject({ id: 'market', dimension: 'market' });
    expect(market!.text).toContain('PF210-1');
    expect(market!.text).toContain('distribuido distributed');
  });

  it('builds each dimension from its own fields, with keywords in Spanish and English', () => {
    const queries = queriesFor(
      caseContentV1.parse({
        header: { language: 'es' },
        classification: { proposed: 'major' },
        investigation: { rootCauseCategory: 'human', rootCauseStatement: 'Error de lectura.' },
        capa: { actions: [{ description: 'Formación del turno.' }], effectiveness: { notNeededJustification: 'Acción puntual.' } },
      }),
    );
    expect(queries.map((q) => [q.dimension, q.text])).toEqual([
      ['classification', 'clasificación de la desviación impacto deviation classification impact assessment: mayor major'],
      ['root_cause', 'investigación causa raíz investigation root cause: error humano human error Error de lectura.'],
      ['capa', 'acción correctiva y preventiva CAPA corrective and preventive action: Formación del turno.'],
      ['effectiveness', 'verificación de la eficacia de la CAPA CAPA effectiveness check: Acción puntual.'],
    ]);
  });
});