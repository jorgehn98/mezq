import { RULE_META, type RuleId, type RuleOutcome, type RuleResult } from '@mezq/contracts/cases';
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

describe('the text of a rule result', () => {
  it('names the target field and words the parameters', () => {
    const order = result('date_order', 'failed', 'event.detectedOn', { earlier: 'event.detectedOn', earlierDate: '2026-12-10', later: 'event.recordedOn', laterDate: '2026-12-02' });
    expect(ruleText(es, order, names)).toBe('Fecha de detección (2026-12-10) no puede ser posterior a Fecha de registro (2026-12-02).');
    expect(ruleText(es, result('required_fields', 'failed', 'capa.actions[0].status'), names)).toBe('Falta Acción CAPA 1 · Estado.');
    const notReady = result('documents_ready', 'failed', 'document:00000000-0000-4000-8000-000000000001', { role: 'deviation_report', state: 'failed' });
    expect(ruleText(es, notReady, names)).toBe('Informe DEV-12.pdf · versión 2 (Registro de desviación) no está listo: error. Solo se envían documentos indexados.');
  });

  it('asks to assess a market action, never presumes a recall (CAS-D6)', () => {
    const market = result('market_action', 'failed', 'product.batches[1]', { status: 'distributed' });
    expect(ruleText(es, market, names)).toBe('Hay que valorar una acción de mercado: Lote 2 está distribuido y el producto puede estar afectado.');
    expect(ruleText(en, market, names)).toBe('Assess a market action: Batch 2 is distributed and the product may be affected.');
    for (const outcome of ['passed', 'failed', 'not_applicable'] as const) {
      expect(es.app.cases.rules.market_action[outcome]).not.toMatch(/retirada|retirar/i);
      expect(en.app.cases.rules.market_action[outcome]).not.toMatch(/recall/i);
    }
  });

  it('leaves no placeholder unfilled in any rule, outcome or language', () => {
    const params: Record<string, string | number> = { role: 'sop', state: 'indexing', status: 'released', classification: 'major', earlier: 'event.occurredOn', later: 'submittedOn', earlierDate: '2026-12-01', laterDate: '2026-11-01', from: '2026-10-01', to: '2026-12-01', days: 61, maxDays: 30 };
    for (const catalog of [es, en]) {
      for (const ruleId of Object.keys(RULE_META) as RuleId[]) {
        for (const outcome of ['passed', 'failed', 'not_applicable'] as const) expect(ruleText(catalog, result(ruleId, outcome, 'investigation', params), names)).not.toMatch(/\{\w+\}/);
      }
    }
  });
});