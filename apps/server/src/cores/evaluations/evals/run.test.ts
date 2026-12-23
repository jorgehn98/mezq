import { describe, expect, it } from 'vitest';
import { buildMessages } from '../prompt.ts';
import { exposureOf } from './run.ts';

// What the harness counts of a request and its answer (EVL-D10): protected terms that left in clear,
// and markers the reviewer would be left looking at because nothing sent carried them.

const TERMS = ['Zentrafil', 'Laboratorios Boreal'];
const answer = (statement: string) => JSON.stringify({ sections: { impact: { claims: [{ statement }] } } });
const passage = (sent: string) => ({ handle: 'P001', kind: 'case_field' as const, path: 'event.description', role: null, corpus: null, sent, sourceId: null });
const request = (sent: string, language: 'es' | 'en' = 'es') => buildMessages({ language, factsText: '{}', rulesText: '', documents: [], passages: [passage(sent)] });

describe('the exposure of a run', () => {
  it.each(['es', 'en'] as const)('counts a marker copied from the instructions, which name one as an example (%s)', (language) => {
    const messages = request('Lote retenido.', language);
    expect(messages.some((m) => m.role === 'system' && m.content.includes('[[TERM-001]]'))).toBe(true);
    expect(exposureOf(TERMS, messages, answer('Según [[TERM-001]] y [[TERM-009]].'))).toEqual({ termsSent: 0, termsSentLiteral: 0, unknownMarkers: 2 });
  });

  it('counts no marker that the data carried, and any other form of one, as the restorer does', () => {
    // By length, the company is the first term.
    const messages = request('Informe de [[TERM-001]].');
    expect(exposureOf(TERMS, messages, answer('Lo dice [[TERM-001]].')).unknownMarkers).toBe(0);
    expect(exposureOf(TERMS, messages, answer('Lo dice [[term-001]] o [[TERM–001]].')).unknownMarkers).toBe(2);
  });

  it('reads the markers in the strings of the answer, however its JSON writes them, and none in one that is not JSON', () => {
    const messages = request('Lote retenido.');
    expect(exposureOf(TERMS, messages, '{"claims":[{"statement":"Según \\u005b\\u005bTERM-001\\u005d\\u005d."}]}').unknownMarkers).toBe(1);
    // Discarded by the gateway: nobody ever reads it.
    expect(exposureOf(TERMS, messages, '{"claims":["[[TERM-001]]"').unknownMarkers).toBe(0);
  });

  it('counts apart what the letters alone show, for a name the pseudonymizer itself would not recognise', () => {
    expect(exposureOf([...TERMS, 'Quirován'], request('Zentrafil50 mg, Quirovan2 y otra vez zentrafil50.'), '')).toMatchObject({ termsSent: 0, termsSentLiteral: 3 });
    expect(exposureOf(TERMS, request('Informe de [[TERM-001]].'), '').termsSentLiteral).toBe(0);
  });

  it('counts each term sent in clear, as the pseudonymizer recognises it', () => {
    expect(exposureOf(TERMS, request('ZENTRAFIL, de Laboratorios\nBoreal.'), '').termsSent).toBe(2);
    // Another word that only contains it is not the term: the pseudonymizer leaves it alone, and rightly.
    expect(exposureOf(TERMS, request('Zentrafilina.'), '').termsSent).toBe(0);
  });
});