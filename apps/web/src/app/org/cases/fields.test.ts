import { describe, expect, it } from 'vitest';
import { es } from '../../../i18n/es.ts';
import { BLANK_ROWS, canonical, checkDraft, getAt, pathLabel, pathOf, sameLinks, SECTIONS, segments, setAt, specOf, withoutRow } from './fields.ts';

const t = es.app.cases;
const draft = { header: { title: 'Etiqueta ilegible', language: 'es' } };

describe('paths of the content', () => {
  it('read a rule’s target as segments and back', () => {
    expect(segments('capa.actions[12].dueOn')).toEqual(['capa', 'actions', 12, 'dueOn']);
    expect(pathOf(['capa', 'actions', 12, 'dueOn'])).toBe('capa.actions[12].dueOn');
    expect(pathOf(['event', 'description'])).toBe('event.description');
  });

  it('name a field with its row, as QA reads it', () => {
    expect(pathLabel(t, 'capa.actions[1].dueOn')).toBe('Acción CAPA 2 · Fecha límite');
    expect(pathLabel(t, 'product.batches[0]')).toBe('Lote 1');
    expect(pathLabel(t, 'event.description')).toBe('Descripción del suceso');
    expect(pathLabel(t, 'impact.patient')).toBe('Impacto en el paciente');
    expect(pathLabel(t, 'submittedOn')).toBe('Fecha de envío');
    expect(pathLabel(t, 'something.else')).toBe('something.else');
  });

  it('set a value by copying only what lies on its path', () => {
    const before = { event: { immediateActions: [{ description: 'a', takenOn: null }] }, header: { title: 'x' } };
    const after = setAt(before, 'event.immediateActions[0].takenOn', '2026-12-01');
    expect(getAt(after, 'event.immediateActions[0].takenOn')).toBe('2026-12-01');
    expect(before.event.immediateActions[0]?.takenOn).toBeNull();
    expect(after.header).toBe(before.header);
  });

  it('every field of the editor, and every field of a new row, has a spec and a label', () => {
    expect(specOf('capa.actions[3].status')?.kind).toMatchObject({ type: 'enum', set: 'capaActionStatuses' });
    const paths = SECTIONS.flatMap((s) => s.rows.flatMap((r) => ('list' in r ? [r.list, ...r.fields.map((f) => f.path)] : [r.path])));
    for (const list of Object.keys(BLANK_ROWS) as (keyof typeof BLANK_ROWS)[]) for (const field of Object.keys(BLANK_ROWS[list])) paths.push(`${list}[].${field}`);
    expect(paths.filter((p) => !(p in t.fields))).toEqual([]);
  });
});

describe('withoutRow', () => {
  it('drops the removed row’s errors and moves those after it up one row', () => {
    const errors = new Map([
      ['capa.actions[0].status', 'statusRequired'],
      ['capa.actions[1].dueOn', 'invalid'],
      ['capa.actions[2].status', 'statusRequired'],
      ['capa.actions[12].dueOn', 'invalid'],
      ['event.immediateActions[2].takenOn', 'invalid'],
      ['capa.actions', 'invalid'],
    ]);
    expect([...withoutRow(errors, 'capa.actions', 1)]).toEqual([
      ['capa.actions[0].status', 'statusRequired'],
      ['capa.actions[1].status', 'statusRequired'],
      ['capa.actions[11].dueOn', 'invalid'],
      ['event.immediateActions[2].takenOn', 'invalid'],
      ['capa.actions', 'invalid'],
    ]);
  });
});

describe('checkDraft', () => {
  it('saves a blank field as null, as the contract parses it', () => {
    const checked = checkDraft({ ...draft, event: { description: '   ' } });
    expect(checked.ok && checked.content.event.description).toBeNull();
  });

  it('names each field to correct by its path', () => {
    const checked = checkDraft({ ...draft, event: { detectedOn: '2026-02-30', immediateActions: [{ description: 'x', takenOn: 'ayer' }] } });
    expect(checked.ok).toBe(false);
    expect(!checked.ok && [...checked.errors.keys()].sort()).toEqual(['event.detectedOn', 'event.immediateActions[0].takenOn']);
  });

  it('refuses a CAPA action without its status: the editor gives none by default (CAS-D6)', () => {
    const checked = checkDraft({ ...draft, capa: { actions: [{ ...BLANK_ROWS['capa.actions'], description: 'Formar al turno' }, { ...BLANK_ROWS['capa.actions'], status: 'planned' }] } });
    expect(!checked.ok && [...checked.errors]).toEqual([['capa.actions[0].status', 'statusRequired']]);
  });
});

describe('comparing with the head', () => {
  it('ignores the order of keys and of links', () => {
    expect(canonical({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } })).toBe(canonical({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }));
    const a = { role: 'sop' as const, evidenceKind: null, versionId: '00000000-0000-4000-8000-000000000001' };
    const b = { role: 'deviation_report' as const, evidenceKind: null, versionId: '00000000-0000-4000-8000-000000000002' };
    expect(sameLinks([a, b], [b, a])).toBe(true);
    expect(sameLinks([a, b], [{ ...a, role: 'evidence', evidenceKind: 'other' }, b])).toBe(false);
  });
});