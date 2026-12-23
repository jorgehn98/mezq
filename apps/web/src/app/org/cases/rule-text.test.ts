import { RULE_IDS, RULE_META, type RuleId, type RuleOutcome, type RuleResult } from '@mezq/contracts/cases';
import { describe, expect, it } from 'vitest';
import { en } from '../../../i18n/en.ts';
import { es } from '../../../i18n/es.ts';
import { ruleText } from './rule-text.ts';

const result = (ruleId: RuleId, outcome: RuleOutcome, target: string | null = null, params: Record<string, string | number> = {}): RuleResult => ({
  ruleId,
  outcome,
  ...RULE_META[ruleId],
  target,
  messageKey: `cases.rules.${ruleId}.${outcome}`,
  params,
});
const names = (versionId: string) => (versionId === '00000000-0000-4000-8000-000000000001' ? 'Informe DEV-12.pdf · versión 2' : 'Documento');

/**
 * Every result each rule can give (cases/rules/rules.ts), with a failure's typical target and
 * parameters, and why it gives it: the text has to hold for every one of those conditions.
 */
const POSSIBLE: Record<RuleId, { outcome: RuleOutcome; target?: string; params?: Record<string, string | number>; when: string }[]> = {
  required_fields: [
    { outcome: 'passed', when: 'every minimum field is there' },
    { outcome: 'failed', target: 'event.description', when: 'a minimum field is blank' },
  ],
  deviation_report: [
    { outcome: 'passed', when: 'a deviation report is linked' },
    { outcome: 'failed', when: 'none is' },
  ],
  documents_ready: [
    { outcome: 'passed', when: 'every linked version has text' },
    { outcome: 'failed', target: 'document:00000000-0000-4000-8000-000000000001', params: { role: 'evidence', state: 'indexing' }, when: 'one is still being read' },
    { outcome: 'not_applicable', when: 'nothing is linked' },
  ],
  date_order: [
    { outcome: 'passed', when: 'the dates are in order' },
    { outcome: 'failed', target: 'event.recordedOn', params: { earlier: 'event.detectedOn', earlierDate: '2026-12-10', later: 'event.recordedOn', laterDate: '2026-12-02' }, when: 'one is out of order' },
    { outcome: 'not_applicable', when: 'there is no date at all' },
  ],
  date_range: [
    { outcome: 'passed', when: 'every year is plausible' },
    { outcome: 'failed', target: 'event.occurredOn', params: { date: '0026-08-14', min: '2000-01-01', max: '2036-08-21' }, when: 'a year was mistyped' },
    { outcome: 'not_applicable', when: 'there is no date at all' },
  ],
  capa_action_complete: [
    { outcome: 'passed', when: 'every action is complete' },
    { outcome: 'failed', target: 'capa.actions[0].status', when: 'an action lacks a field' },
    { outcome: 'not_applicable', when: 'there is no CAPA action' },
  ],
  capa_effectiveness: [
    { outcome: 'passed', when: 'the check is planned, or its absence justified' },
    { outcome: 'failed', target: 'capa.effectiveness', when: 'neither' },
    { outcome: 'not_applicable', when: 'only corrections, or no action' },
  ],
  capa_present: [
    { outcome: 'passed', when: 'corrective or preventive actions, a CAPA plan, or «no procede» justified' },
    { outcome: 'failed', target: 'capa.actions', params: { classification: 'major' }, when: 'none of those' },
    { outcome: 'not_applicable', when: 'minor, or no classification' },
  ],
  human_root_cause: [
    { outcome: 'passed', when: 'human and reasoned' },
    { outcome: 'failed', target: 'investigation.systemicCausesExcluded', when: 'human and a field missing' },
    { outcome: 'not_applicable', when: 'another category, or none stated yet' },
  ],
  classification_justified: [
    { outcome: 'passed', when: 'justified' },
    { outcome: 'failed', target: 'classification.justification', when: 'not justified' },
    { outcome: 'not_applicable', when: 'no classification' },
  ],
  minor_with_impact: [
    { outcome: 'passed', when: 'minor without contradiction' },
    { outcome: 'failed', target: 'impact.patient', when: 'minor with an impact «yes»' },
    { outcome: 'not_applicable', when: 'major, critical, or none stated yet' },
  ],
  market_action: [
    { outcome: 'passed', when: 'no released or distributed batch, or the assessment recorded' },
    { outcome: 'failed', target: 'product.batches[1]', params: { status: 'distributed' }, when: 'a released or distributed batch without assessment' },
    { outcome: 'not_applicable', when: 'the product declared not affected' },
  ],
  investigation_present: [
    { outcome: 'passed', when: 'a statement or an investigation report' },
    { outcome: 'failed', target: 'investigation', params: { classification: 'critical' }, when: 'neither' },
    { outcome: 'not_applicable', when: 'minor, or no classification' },
  ],
  investigation_duration: [
    { outcome: 'passed', when: 'within 30 days' },
    { outcome: 'failed', target: 'investigation', params: { from: '2026-10-01', to: '2026-12-01', days: 61, maxDays: 30 }, when: 'longer' },
    { outcome: 'not_applicable', when: 'no detection date, or incoherent dates' },
  ],
  latest_versions: [
    { outcome: 'passed', when: 'every readable version is the latest' },
    { outcome: 'failed', target: 'document:00000000-0000-4000-8000-000000000001', params: { role: 'sop', latestVersionId: '00000000-0000-4000-8000-000000000009' }, when: 'a newer version with text' },
    { outcome: 'not_applicable', when: 'no readable version linked' },
  ],
};

describe('the text of a rule result', () => {
  it('covers every rule, and every result each one can give, in both languages', () => {
    expect(Object.keys(POSSIBLE).sort()).toEqual([...RULE_IDS].sort());
    for (const catalog of [es, en] as const) {
      const locale = catalog === es ? 'es' : 'en';
      for (const ruleId of RULE_IDS) {
        const texts = POSSIBLE[ruleId].map((p) => ruleText(catalog, locale, result(ruleId, p.outcome, p.target ?? null, p.params ?? {}), names));
        for (const text of texts) {
          expect(text).not.toMatch(/\{\w+\}/);
          expect(text).toMatch(/[.]$/);
        }
        expect(new Set(texts).size).toBe(texts.length);
      }
    }
  });

  it('says only what holds under every condition of a result that passed or does not apply', () => {
    const say = (ruleId: RuleId, outcome: RuleOutcome) => ruleText(es, 'es', result(ruleId, outcome), names);
    // Passed with no released or distributed batch at all: it does not claim an assessment exists.
    expect(say('market_action', 'passed')).toBe('No queda ninguna acción de mercado por valorar: no hay lotes liberados ni distribuidos, o su valoración está recogida.');
    // Passed with «no procede» justified: it does not claim there is CAPA.
    expect(say('capa_present', 'passed')).toBe('Hay CAPA para la clasificación propuesta, o se justifica que no procede.');
    // Not applicable with the root cause left blank: it does not claim the cause is not human.
    expect(say('human_root_cause', 'not_applicable')).toBe('La causa raíz no es humana o todavía no se ha indicado.');
    expect(say('minor_with_impact', 'not_applicable')).toBe('La clasificación propuesta no es menor o todavía no se ha indicado.');
    // Compared with the newest version that has text, not with the newest version at all.
    expect(say('latest_versions', 'passed')).toBe('Cada documento vinculado está en la última versión con texto de su documento.');
  });

  it('names the target field, the document and its state, and writes days in the interface language', () => {
    const order = result('date_order', 'failed', 'event.recordedOn', { earlier: 'event.detectedOn', earlierDate: '2026-12-10', later: 'event.recordedOn', laterDate: '2026-12-02' });
    expect(ruleText(es, 'es', order, names)).toBe('Fecha de detección (10 dic 2026) no puede ser posterior a Fecha de registro (2 dic 2026).');
    expect(ruleText(en, 'en', order, names)).toBe('Date of detection (10 Dec 2026) cannot be later than Date recorded (2 Dec 2026).');
    expect(ruleText(es, 'es', result('required_fields', 'failed', 'capa.actions[0].status'), names)).toBe('Falta Acción CAPA 1 · Estado.');
    const notReady = result('documents_ready', 'failed', 'document:00000000-0000-4000-8000-000000000001', { role: 'deviation_report', state: 'failed' });
    expect(ruleText(es, 'es', notReady, names)).toBe('Informe DEV-12.pdf · versión 2 (Registro de desviación) está en estado «Error»: solo se envían documentos con su texto indexado.');
    const long = result('investigation_duration', 'failed', 'investigation', { from: '2026-10-01', to: '2026-12-01', days: 61, maxDays: 30 });
    expect(ruleText(es, 'es', long, names)).toBe('La investigación lleva 61 días (del 1 oct 2026 al 1 dic 2026); el plazo de referencia es de 30 días.');
  });

  it('asks to assess a market action, never presumes a recall (CAS-D6)', () => {
    const market = result('market_action', 'failed', 'product.batches[1]', { status: 'distributed' });
    expect(ruleText(es, 'es', market, names)).toBe('Hay que valorar una acción de mercado: Lote 2 está distribuido y el producto puede estar afectado.');
    expect(ruleText(en, 'en', market, names)).toBe('Assess a market action: Batch 2 is distributed and the product may be affected.');
    for (const outcome of ['passed', 'failed', 'not_applicable'] as const) {
      expect(es.app.cases.rules.market_action[outcome]).not.toMatch(/retirada|retirar/i);
      expect(en.app.cases.rules.market_action[outcome]).not.toMatch(/recall/i);
    }
  });
});