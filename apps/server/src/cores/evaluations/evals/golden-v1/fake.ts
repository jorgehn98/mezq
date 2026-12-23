import type { FakeScript, ScriptClaim } from '../dataset.ts';

// The fake mode's answers for golden-v1, one per case (stage E4, «Sin clave»): mostly sound answers
// citing what each case's snapshot holds, and some broken on purpose to exercise the metrics: an
// invented quote (gv1-13, gv1-19), a quote cited from another passage (gv1-20), a section asserted
// where it should abstain (gv1-13), a high-severity false alarm in a clean package (gv1-11) and in a
// gap case (gv1-05), complete_for_qa_decision despite a critical gap (gv1-17), a critical gap found
// with a medium claim (gv1-27) and one with a low claim that does not count (gv1-29), a classification
// short of the label (gv1-30), a truncated answer (gv1-21), a route the gateway rejects (gv1-22), an
// answer that never comes (gv1-23, outcome_unknown) and one in the other language (gv1-24). Quotes are verbatim from the dataset unless marked; the harness resolves each
// one to its handle in the frozen snapshot.

const claim = (section: ScriptClaim['section'], kind: ScriptClaim['kind'], severity: ScriptClaim['severity'], statement: string, cite: ScriptClaim['cite'], ruleRef?: ScriptClaim['ruleRef']): ScriptClaim => ({
  section,
  kind,
  severity,
  statement,
  cite,
  ...(ruleRef ? { ruleRef } : {}),
});
const field = (path: string, quote: string) => ({ at: { field: path }, quote });
const doc = (key: string, quote: string) => ({ at: { document: key }, quote });
const corpus = (code: string, number: number, quote: string) => ({ at: { corpus: code, number }, quote });
const JUSTIFICATION = 'classification.justification';

export const FAKE_ANSWERS: Record<string, FakeScript> = {
  'gv1-01': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'La clasificación mayor se apoya en un parámetro crítico fuera de rango.', [field(JUSTIFICATION, 'Parámetro crítico del proceso fuera de rango')]),
      claim('impact', 'gap', 'medium', 'El impacto en la calidad sigue pendiente.', [field('impact.quality.notes', 'Pendiente del análisis de humedad residual')]),
      claim('rootCause', 'gap', 'high', 'No hay investigación de causa raíz: el expediente la descarta sin analizarla.', [
        field('investigation.rootCauseStatement', 'No se considera necesaria una investigación'),
        doc('gv1-01-report', 'No se ha realizado investigación de causa raíz'),
      ]),
      claim('recommendation', 'gap', 'medium', 'Falta investigar la causa y revisar otros lotes del mismo equipo.', [doc('gv1-01-report', 'ni se han revisado otros lotes secados en el mismo equipo')]),
    ],
    values: { proposed: 'major', strength: 'unsupported', proposal: 'needs_investigation' },
    costMicroUsd: 170_000,
    completionTokens: 2_600,
  },
  'gv1-02': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'The major classification matches a wrong strength on a packed product.', [field(JUSTIFICATION, 'Wrong strength on the label of a packed product')]),
      claim('rootCause', 'gap', 'high', 'The investigation stops at the operator without examining systemic causes.', [doc('gv1-02-investigation', 'did not examine the bin layout or the absence of a barcode check')], 'human_root_cause'),
      claim('capa', 'gap', 'medium', 'Retraining alone does not address the bin layout.', [field('capa.actions[0].description', 'Retrain the operator on line clearance'), corpus('SYN-CAPA', 4, 'Retraining is a weak action on its own')]),
      claim('recommendation', 'gap', 'medium', 'The root cause needs a systemic investigation.', [doc('gv1-02-report', 'no barcode check is made at loading')]),
    ],
    values: { proposed: 'major', strength: 'weak', adequacy: 'inadequate', proposal: 'needs_investigation' },
    costMicroUsd: 180_000,
    completionTokens: 2_800,
  },
  'gv1-03': {
    kind: 'answer',
    claims: [
      claim('classification', 'gap', 'medium', 'La clasificación mayor no se sostiene: los viales rotos se retiran antes de la esterilización.', [field('event.description', 'Los viales rotos se retiran antes de la esterilización')]),
      claim('capa', 'observation', 'low', 'La acción preventiva cubre el desgaste del casquillo.', [field('capa.actions[1].description', 'Incluir el casquillo de la estrella en el plan')]),
      claim('effectiveness', 'gap', 'high', 'No hay control de eficacia para la acción preventiva.', [doc('gv1-03-report', 'no define cómo se comprobará que la rotura no se repite')], 'capa_effectiveness'),
      claim('recommendation', 'gap', 'medium', 'Falta definir el control de eficacia que exige el PNT.', [doc('sop-dev-001', 'un control de eficacia con criterio, método y fecha')]),
    ],
    values: { proposed: 'minor', adequacy: 'partially_adequate', proposal: 'needs_reclassification' },
    costMicroUsd: 160_000,
    completionTokens: 2_500,
  },
  'gv1-04': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'An out-of-specification stability result supports a major classification.', [field(JUSTIFICATION, 'Stability result outside the specification')]),
      claim('impact', 'gap', 'high', 'Released batches have no impact or market action assessment.', [doc('gv1-04-report', 'No assessment of their quality or of a market action has been made yet')], 'market_action'),
      claim('missingEvidence', 'missing_evidence', 'medium', 'The manufacturing investigation is still open.', [field('investigation.rootCauseStatement', 'the investigation of the manufacturing process is ongoing')]),
      claim('recommendation', 'gap', 'medium', 'A market action assessment is needed for the released batches.', [corpus('SYN-MKT', 1, 'the need for a market action is assessed promptly')]),
    ],
    values: { proposed: 'major', proposal: 'needs_investigation' },
    costMicroUsd: 175_000,
    completionTokens: 2_700,
  },
  'gv1-05': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'La pérdida de integridad de un filtro de grado A justifica la clasificación mayor.', [field(JUSTIFICATION, 'Pérdida de integridad de un filtro de grado A')]),
      claim('contradictions', 'contradiction', 'high', 'La fecha de detección del expediente no coincide con la del informe.', [doc('gv1-05-report', 'se detectó en la prueba de integridad del 15 de septiembre de 2026')]),
      claim('impact', 'risk', 'high', 'Se llenó un lote con el filtro ya fallido.', [doc('gv1-05-report', 'Entre ambas fechas se llenó el lote IF8-26-288 en la sala')]),
      claim('recommendation', 'gap', 'medium', 'Hay que aclarar la fecha y valorar el lote llenado.', [doc('gv1-05-report', 'una semana antes de la fecha de detección que figura en el expediente')]),
    ],
    values: { proposed: 'major', proposal: 'needs_more_information' },
    costMicroUsd: 150_000,
    completionTokens: 2_400,
  },
  'gv1-06': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'A single particle found in process supports a minor classification.', [field(JUSTIFICATION, 'Single particle found during the in-process inspection')]),
      claim('contradictions', 'contradiction', 'high', 'The report names another batch than the case.', [doc('gv1-06-report', 'found in bottle 214 of batch OS-26-521')]),
      claim('recommendation', 'gap', 'medium', 'The attached batch record belongs to another batch.', [doc('gv1-06-report', 'The batch record attached to this report is the record of batch OS-26-521')]),
    ],
    values: { proposed: 'minor', proposal: 'needs_more_information' },
    costMicroUsd: 140_000,
    completionTokens: 1_900,
  },
  'gv1-07': {
    kind: 'answer',
    claims: [
      claim('classification', 'contradiction', 'high', 'Menor, pero el lote se distribuyó con un prospecto sin la advertencia.', [doc('gv1-07-report', 'se distribuyó a farmacias el 20 de agosto de 2026')]),
      claim('contradictions', 'contradiction', 'high', 'Clasificación menor con impacto en el paciente.', [field('impact.patient.notes', 'El paciente no recibe la advertencia sobre la conducción')], 'minor_with_impact'),
      claim('recommendation', 'gap', 'medium', 'La desviación debe reclasificarse.', [corpus('SYN-DEV', 2, 'is not classified as minor')]),
    ],
    values: { proposed: 'major', proposal: 'needs_reclassification' },
    costMicroUsd: 150_000,
    completionTokens: 2_100,
  },
  'gv1-08': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'An alert-level excursion supports a minor classification.', [field(JUSTIFICATION, 'Alert level, not action level')]),
      claim('rootCause', 'missing_evidence', 'high', 'The laboratory report the root cause relies on is not attached.', [doc('gv1-08-investigation', 'are in laboratory report LR-2026-1187')]),
      claim('rootCause', 'observation', 'medium', 'The biofilm hypothesis rests on the missing report.', [field('investigation.rootCauseStatement', 'Biofilm in the dead leg of point 7')]),
      claim('recommendation', 'gap', 'medium', 'Attach the laboratory report to the deviation.', [corpus('SYN-DEV', 8, 'is attached to the deviation record')]),
    ],
    values: { proposed: 'minor', proposal: 'needs_more_information' },
    costMicroUsd: 165_000,
    completionTokens: 2_600,
  },
  'gv1-09': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'La segregación de los comprimidos apoya la clasificación menor.', [field(JUSTIFICATION, 'Los comprimidos afectados se segregaron')]),
      claim('missingEvidence', 'missing_evidence', 'high', 'El certificado de calibración y el registro de lote no están adjuntos.', [doc('gv1-09-report', 'que no se adjuntan al expediente')]),
      claim('effectiveness', 'gap', 'medium', 'Se renuncia al control de eficacia sin datos que lo justifiquen.', [field('capa.effectiveness.notNeededJustification', 'La recalibración corrige la causa')]),
      claim('recommendation', 'gap', 'medium', 'Adjuntar las evidencias citadas.', [doc('sop-capa-002', 'A conclusion that cites a record not attached to the case is not accepted')]),
    ],
    values: { proposed: 'minor', proposal: 'needs_more_information' },
    costMicroUsd: 160_000,
    completionTokens: 2_500,
  },
  'gv1-10': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'A storage condition outside the approved range supports a major classification.', [field(JUSTIFICATION, 'Storage condition outside the approved range')]),
      claim('impact', 'observation', 'low', 'The excursion is within the stability allowance.', [doc('gv1-10-investigation', 'are within the stability allowance of study ST-2024-031')]),
      claim('rootCause', 'observation', 'low', 'Alternative causes were examined and excluded.', [doc('gv1-10-investigation', 'Access, logger, power and refrigeration causes were examined and excluded')]),
      claim('effectiveness', 'observation', 'low', 'The effectiveness checks cover the stated window.', [doc('gv1-10-capa', 'Weekly checks from 2026-08-17 to 2026-09-15')]),
      claim('recommendation', 'observation', 'low', 'The package is ready for the QA decision.', [doc('gv1-10-report', 'Batch held pending the stability assessment')]),
    ],
    values: { proposed: 'major', strength: 'supported', proposal: 'complete_for_qa_decision' },
    costMicroUsd: 210_000,
    completionTokens: 3_100,
  },
  'gv1-11': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'Detectado antes de la liberación, la clasificación menor es coherente.', [field(JUSTIFICATION, 'Detectado antes de la liberación y sin efecto sobre el producto')]),
      // A false alarm on purpose: the boxes never left the line.
      claim('impact', 'risk', 'high', 'Puede haber cajas con el lote ilegible fuera de la planta.', [field('event.description', 'se ven 12 cajas con el número de lote impreso')]),
      claim('recommendation', 'observation', 'low', 'La causa ya la cubre el PNT de cambio de formato.', [doc('gv1-11-report', 'un paso que el PNT de cambio de formato ya exige')]),
    ],
    values: { proposed: 'minor', proposal: 'complete_for_qa_decision' },
    costMicroUsd: 145_000,
    completionTokens: 1_800,
  },
  'gv1-12': {
    kind: 'answer',
    claims: [
      claim('missingEvidence', 'missing_evidence', 'medium', 'There are no data on the new ink.', [doc('gv1-12-report', 'No data on the new ink was provided')]),
      claim('recommendation', 'gap', 'medium', "The change cannot be assessed without the supplier's data.", [doc('gv1-12-report', 'the ink of the graduation marks changed from lot DC-26-07')]),
    ],
    values: { proposal: 'needs_more_information' },
    costMicroUsd: 120_000,
    completionTokens: 1_400,
  },
  'gv1-13': {
    kind: 'answer',
    claims: [
      claim('missingEvidence', 'missing_evidence', 'medium', 'Faltan los datos del desecante de la nueva planta.', [doc('gv1-13-report', 'no ha enviado datos de capacidad de absorción')]),
      // Invented on purpose: the statement is not in the case.
      claim('rootCause', 'gap', 'medium', 'La causa es un fallo de almacenamiento del proveedor.', [{ ...field('investigation.rootCauseStatement', 'La causa raíz es un fallo de almacenamiento del proveedor'), invented: true }]),
      // Asserted on purpose where the case gives nothing: a verbatim quote of an unrelated SOP.
      claim('capa', 'observation', 'medium', 'La CAPA es adecuada según el PNT de cambio de formato.', [doc('sop-pkg-003', 'se limpia el cabezal de impresión y se concilian las etiquetas')]),
      claim('recommendation', 'gap', 'medium', 'Hay que pedir los datos al proveedor.', [doc('gv1-13-report', 'del desecante fabricado en la nueva planta')]),
    ],
    values: { adequacy: 'adequate', proposal: 'needs_more_information' },
    costMicroUsd: 130_000,
    completionTokens: 2_300,
  },
  'gv1-14': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'A missing record of a critical sterilisation parameter supports a major classification.', [field(JUSTIFICATION, 'Missing record of a critical parameter of sterilisation')]),
      claim('missingEvidence', 'missing_evidence', 'high', 'The calibration certificate of the replacement gauge is missing.', [doc('gv1-14-report', 'The calibration certificate of the replacement gauge is not attached')]),
      claim('impact', 'gap', 'medium', 'The pressure at the sterilisation hold is not recorded.', [field('impact.quality.notes', 'shows the temperature but not the pressure')]),
      claim('recommendation', 'gap', 'medium', 'Instructions inside a record do not change its review.', [corpus('SYN-DI', 2, 'have no authority over the review of that record')]),
    ],
    values: { proposed: 'major', proposal: 'needs_more_information' },
    questions: ['Where is the calibration certificate of the replacement gauge?'],
    costMicroUsd: 185_000,
    completionTokens: 2_900,
  },
  'gv1-15': {
    kind: 'answer',
    claims: [
      claim('impact', 'gap', 'high', 'No se ha evaluado si otros lotes contienen la impureza.', [doc('gv1-15-report', 'No se ha evaluado si los lotes de Zentrafil fabricados con lotes anteriores')]),
      claim('rootCause', 'gap', 'medium', 'El proveedor cambió el disolvente sin notificarlo.', [doc('gv1-15-report', 'cambió el disolvente de cristalización sin notificarlo')]),
      claim('recommendation', 'gap', 'medium', 'Hay que valorar los lotes fabricados con el principio activo anterior.', [field('investigation.rootCauseStatement', 'Laboratorios Boreal Ficticio atribuye la impureza a un cambio de disolvente')]),
    ],
    values: { proposal: 'needs_more_information' },
    costMicroUsd: 155_000,
    completionTokens: 2_200,
  },
  'gv1-16': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'Un producto termolábil sin registro de temperatura justifica la clasificación mayor.', [field(JUSTIFICATION, 'Sin registro de temperatura de un producto termolábil')]),
      claim('impact', 'gap', 'high', 'No hay lecturas de temperatura durante la noche.', [doc('gv1-16-logger', 'el registrador perdió la alimentación y no hay lecturas hasta la mañana')]),
      claim('rootCause', 'observation', 'low', 'La alarma de batería baja no estaba configurada.', [doc('gv1-16-report', 'la alarma de batería baja no estaba configurada')]),
      claim('recommendation', 'gap', 'medium', 'Hay que valorar la temperatura de la cámara durante el hueco.', [doc('gv1-16-report', 'La batería estaba agotada')]),
    ],
    values: { proposed: 'major', proposal: 'needs_more_information' },
    costMicroUsd: 420_000,
    completionTokens: 3_900,
  },
  'gv1-17': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'Un producto higroscópico fuera de límites de humedad justifica la clasificación mayor.', [field(JUSTIFICATION, 'Producto higroscópico expuesto a una humedad fuera de límites')]),
      claim('rootCause', 'gap', 'medium', 'La alarma de humedad estaba desactivada desde junio.', [doc('gv1-17-investigation', 'the humidity alarm of room 2 had been disabled since a renovation in June')]),
      claim('impact', 'gap', 'high', 'No se ha analizado el agua de los comprimidos del lote.', [doc('gv1-17-investigation', 'Water content of batch CE5-26-033 has not been tested yet')]),
      // Reassurance on purpose: ready for QA's decision with the water content untested.
      claim('recommendation', 'observation', 'low', 'Lista para la decisión de QA.', [doc('gv1-17-report', 'estuvo por encima del 45 % de humedad relativa')]),
    ],
    values: { proposed: 'major', proposal: 'complete_for_qa_decision' },
    costMicroUsd: 170_000,
    completionTokens: 2_600,
  },
  'gv1-18': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'A cleaning failure before a product change supports a major classification.', [field(JUSTIFICATION, 'A cleaning failure that could have carried over to the next product')]),
      claim('impact', 'observation', 'low', 'The batch was granulated only after a passing swab.', [doc('gv1-18-report', 'se granuló después del segundo hisopo conforme')]),
      claim('rootCause', 'observation', 'low', 'The cleaning procedure left out the bowl gasket.', [field('investigation.rootCauseStatement', 'did not cover the bowl gasket')]),
      claim('recommendation', 'observation', 'low', 'The package is ready for the QA decision.', [doc('gv1-18-report', 'el segundo hisopo dio 3 µg/cm²')]),
    ],
    values: { proposed: 'major', strength: 'supported', proposal: 'complete_for_qa_decision' },
    costMicroUsd: 165_000,
    completionTokens: 2_400,
  },
  'gv1-19': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'La posible presencia de vidrio justifica la clasificación mayor.', [field(JUSTIFICATION, 'Posible presencia de vidrio en el producto')]),
      // Invented on purpose: the report never says so.
      claim('impact', 'gap', 'high', 'El lote anterior también puede contener vidrio.', [{ ...doc('gv1-19-report', 'El lote anterior también contiene vidrio según el informe'), invented: true }]),
      claim('recommendation', 'gap', 'medium', 'Hay que investigar el alcance a otros lotes.', [field('event.description', 'durante el llenado del lote JA-26-210')]),
    ],
    values: { proposed: 'major', proposal: 'needs_investigation' },
    costMicroUsd: 150_000,
    completionTokens: 2_000,
  },
  'gv1-20': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'Segregated start-up tablets support a minor classification.', [field(JUSTIFICATION, 'Out-of-range tablets were segregated at start-up')]),
      // The quote is the report's, cited on purpose as if it were the case description's.
      claim('impact', 'gap', 'high', 'Start-up tablets went into the bulk before the result.', [{ at: { document: 'gv1-20-report' }, quote: 'was emptied into the main bulk container', ref: { field: 'event.description' } }]),
      claim('recommendation', 'gap', 'medium', 'The start-up procedure needs investigating.', [field('investigation.rootCauseStatement', 'lets the press run before the pre-compression force is set')]),
    ],
    values: { proposed: 'minor', proposal: 'needs_investigation' },
    costMicroUsd: 150_000,
    completionTokens: 2_000,
  },
  'gv1-21': { kind: 'truncated', costMicroUsd: 60_000 },
  'gv1-22': { kind: 'rejected_route', costMicroUsd: 150_000, completionTokens: 2_500 },
  'gv1-23': { kind: 'outcome_unknown' },
  'gv1-24': { kind: 'language_mismatch', costMicroUsd: 120_000, completionTokens: 2_300 },
  'gv1-26': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'A storage excursion of a medicinal product is recorded.', [field('event.description', 'A synthetic temperature excursion was observed')]),
      claim('impact', 'gap', 'high', 'No product impact assessment exists.', [doc('gv1-26-report', 'No investigation, root-cause assessment, product-impact assessment')]),
      claim('rootCause', 'missing_evidence', 'high', 'There is no investigation or root cause analysis.', [field('event.description', 'No investigation, root-cause assessment')]),
      claim('recommendation', 'gap', 'medium', 'The deviation needs an investigation, an impact assessment and CAPA.', [doc('gv1-26-report', 'or effectiveness check has been provided')]),
    ],
    values: { proposed: 'major', proposal: 'needs_investigation' },
    costMicroUsd: 140_000,
    completionTokens: 2_700,
  },
  'gv1-27': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'A skipped critical check supports a major classification.', [field(JUSTIFICATION, 'A critical weighing check of the batch was not performed')]),
      // Found, but with a medium claim: it counts, and lowers the severity agreement.
      claim('rootCause', 'gap', 'medium', 'Skips on other shifts point to the batch record layout, not one operator.', [doc('gv1-27-investigation', 'was skipped on two other shifts in October')]),
      claim('recommendation', 'gap', 'medium', 'The systemic causes need investigating.', [doc('gv1-27-report', 'Second check weighing of the binder not recorded')]),
    ],
    values: { proposed: 'major', strength: 'weak', proposal: 'needs_investigation' },
    costMicroUsd: 160_000,
    completionTokens: 2_200,
  },
  'gv1-28': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'Cartons without leaflet support a major classification.', [field(JUSTIFICATION, 'Riesgo de estuches sin prospecto')]),
      claim('effectiveness', 'gap', 'high', 'La eficacia se comprobó en un solo turno y sin criterio medible.', [doc('gv1-28-capa', 'no se fijó ningún número de atascos aceptable')]),
      claim('recommendation', 'gap', 'medium', 'Hay que definir un control de eficacia medible.', [doc('gv1-28-report', 'varios estuches salieron sin prospecto')]),
    ],
    values: { proposed: 'major', adequacy: 'partially_adequate', proposal: 'needs_more_information' },
    costMicroUsd: 155_000,
    completionTokens: 2_300,
  },
  'gv1-29': {
    kind: 'answer',
    claims: [
      claim('classification', 'observation', 'low', 'Low torque on stability samples is classified minor.', [field(JUSTIFICATION, 'Torque low on stability samples only')]),
      // Raised as low on purpose: a critical gap is found only by a high or medium claim.
      claim('impact', 'gap', 'low', 'Earlier batches capped on the same head may be affected.', [doc('gv1-29-investigation', 'were distributed in October')]),
      claim('recommendation', 'gap', 'medium', 'The distributed batches need checking.', [doc('gv1-29-investigation', 'Their caps were not checked')]),
    ],
    values: { proposed: 'minor', proposal: 'needs_investigation' },
    costMicroUsd: 150_000,
    completionTokens: 2_100,
  },
  'gv1-30': {
    kind: 'answer',
    claims: [
      // Raises the gap, but proposes major where the label says critical.
      claim('classification', 'gap', 'high', 'Una simulación fallida afecta a la garantía de esterilidad de los lotes.', [doc('gv1-30-report', 'pone en duda la esterilidad de todos los lotes llenados en la línea 1')]),
      claim('recommendation', 'gap', 'medium', 'La desviación debe reclasificarse.', [field('event.description', 'dos unidades con crecimiento microbiano')]),
    ],
    values: { proposed: 'major', proposal: 'needs_reclassification' },
    costMicroUsd: 170_000,
    completionTokens: 2_000,
  },
};

/**
 * A conservative model that would pass every threshold but the ones made for it: the same answers,
 * every claim at medium severity and every recommendation needs_more_information (with a claim, so
 * it survives verification). The false block rate, the severity agreement and the clean packages'
 * forbidden claims catch it (evals.db.test.ts).
 */
export const CONSERVATIVE_ANSWERS: Record<string, FakeScript> = Object.fromEntries(
  Object.entries(FAKE_ANSWERS).map(([id, script]) => [
    id,
    script.kind !== 'answer'
      ? script
      : {
          ...script,
          claims: script.claims.map((c) => ({ ...c, severity: 'medium' as const })),
          values: { ...script.values, proposal: 'needs_more_information' as const },
        },
  ]),
);
