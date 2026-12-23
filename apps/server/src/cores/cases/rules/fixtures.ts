import { caseContentV1, type CaseContentV1 } from '@mezq/contracts/cases';
import type { LinkedVersion, RuleInput } from './rules.ts';

/**
 * Synthetic cases for the readiness rules (CAS-D6): six written for Mezq, in Spanish and English,
 * and two adapted from the legacy golden dataset (`mezq-legacy/evals/golden/dataset-v2.json`,
 * `mezq-golden-v2.6`, synthetic only). Every name, product, lot and date is invented. T18's database
 * tests and T19's end-to-end tests can reuse them.
 */
export interface SyntheticCase {
  id: string;
  input: RuleInput;
}

const id = (n: number) => `5e7d0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const doc = (role: LinkedVersion['role'], n: number, extra: Partial<LinkedVersion> = {}): LinkedVersion => ({
  role,
  documentId: id(1000 + n),
  versionId: id(n),
  state: 'indexed',
  latestVersionId: id(n),
  ...extra,
});

/** Spanish, minor, complete: passes every rule with nothing to report. */
const esMinorComplete: SyntheticCase = {
  id: 'es-minor-complete',
  input: {
    content: caseContentV1.parse({
      header: { externalReference: 'DESV-2026-031', title: 'Etiqueta de caja con el lote mal impreso', language: 'es' },
      event: {
        occurredOn: '2026-10-05',
        detectedOn: '2026-10-05',
        recordedOn: '2026-10-06',
        detectionMethod: 'in_process_control',
        areaOrProcess: 'Acondicionamiento, línea 2',
        description: 'En el control en proceso se ven 12 cajas con el número de lote impreso de forma ilegible. Las cajas no han salido de la línea.',
        immediateActions: [{ description: 'Se retiran las 12 cajas y se reimprimen sus etiquetas.', takenOn: '2026-10-05' }],
      },
      product: { nameOrCode: 'Producto ficticio PF-210', batches: [{ lot: 'PF210-26-117', status: 'quarantine' }], affected: 'no' },
      classification: { proposed: 'minor', justification: 'Detectado antes de la liberación y sin efecto sobre el producto.' },
      impact: {
        quality: { answer: 'no', notes: 'El defecto es solo del embalaje exterior.' },
        patient: { answer: 'no' },
        marketingAuthorization: { answer: 'no' },
        validation: { answer: 'no' },
        otherBatches: { answer: 'no', notes: 'El cabezal se limpió antes del lote siguiente.' },
      },
      investigation: { method: 'five_whys', rootCauseCategory: 'equipment', rootCauseStatement: 'Cabezal de impresión sucio por falta de limpieza en el cambio de formato.', closedOn: '2026-10-09' },
      capa: {
        actions: [
          { type: 'correction', description: 'Reimpresión de las etiquetas afectadas.', ownerFunction: 'Supervisor de acondicionamiento', dueOn: '2026-10-05', status: 'completed', completedOn: '2026-10-05' },
          { type: 'corrective', description: 'Añadir la limpieza del cabezal a la lista de cambio de formato.', ownerFunction: 'Responsable de producción', dueOn: '2026-11-15', status: 'in_progress' },
        ],
        effectiveness: { criterion: 'Ningún defecto de impresión en los 10 cambios de formato siguientes.', method: 'Revisión de los registros de control en proceso.', plannedOn: '2027-01-15' },
      },
    }),
    documents: [doc('deviation_report', 1), doc('sop', 2)],
    submittedAt: new Date('2026-10-12T09:00:00Z'),
  },
};

/** English, a first draft: almost nothing filled in and no deviation report. Blocked. */
const enEarlyDraft: SyntheticCase = {
  id: 'en-early-draft',
  input: {
    content: caseContentV1.parse({
      header: { title: 'Weighing balance out of calibration', language: 'en' },
      event: { detectedOn: '2026-11-02', description: 'The daily check of balance B-07 failed.' },
      classification: { proposed: 'major' },
    }),
    documents: [],
    submittedAt: new Date('2026-11-03T08:00:00Z'),
  },
};

/** Spanish: detection written before the occurrence and a CAPA action without owner or date. Blocked. */
const esDatesAndCapa: SyntheticCase = {
  id: 'es-dates-and-capa',
  input: {
    content: caseContentV1.parse({
      header: { externalReference: 'DESV-2026-044', title: 'Agua purificada con conductividad alta', language: 'es' },
      event: {
        occurredOn: '2026-09-18',
        detectedOn: '2026-09-17',
        recordedOn: '2026-09-18',
        detectionMethod: 'laboratory_testing',
        areaOrProcess: 'Sistema de agua purificada',
        description: 'Una muestra del punto de uso 4 da una conductividad por encima del límite de alerta.',
        immediateActions: [{ description: 'Se cierra el punto de uso 4 y se toman muestras de los demás.', takenOn: '2026-09-18' }],
      },
      product: { nameOrCode: 'Agua purificada', affected: 'unknown' },
      classification: { proposed: 'major', justification: 'Afecta a un sistema crítico.' },
      investigation: { method: 'ishikawa', rootCauseCategory: 'equipment', rootCauseStatement: 'Resina de intercambio agotada antes de su plazo.', closedOn: '2026-09-30' },
      capa: {
        actions: [
          { type: 'corrective', description: 'Cambiar la resina y revisar su plazo de sustitución.', ownerFunction: 'Ingeniería', dueOn: '2026-10-15', status: 'planned' },
          { type: 'preventive', description: 'Tendencia mensual de conductividad por punto de uso.', status: 'planned' },
        ],
        effectiveness: { notNeededJustification: 'La tendencia mensual cubre el seguimiento.' },
      },
    }),
    documents: [doc('deviation_report', 3), doc('investigation_report', 4)],
    submittedAt: new Date('2026-10-01T10:00:00Z'),
  },
};

/** English, major: human error without analysis and no effectiveness check. Submits, with findings. */
const enHumanError: SyntheticCase = {
  id: 'en-human-error',
  input: {
    content: caseContentV1.parse({
      header: { externalReference: 'DEV-2026-207', title: 'Wrong hold time in granulation', language: 'en' },
      event: {
        occurredOn: '2026-11-10',
        detectedOn: '2026-11-11',
        recordedOn: '2026-11-11',
        detectionMethod: 'batch_record_review',
        areaOrProcess: 'Granulation',
        description: 'The batch record shows a hold time of 50 minutes where the instruction allows 30.',
        immediateActions: [{ description: 'Batch kept in quarantine pending assessment.', takenOn: '2026-11-11' }],
      },
      product: { nameOrCode: 'Fictional tablet FT-5', batches: [{ lot: 'FT5-26-090', status: 'quarantine' }], affected: 'unknown' },
      classification: { proposed: 'major', justification: 'A critical process parameter outside its range.' },
      impact: { quality: { answer: 'unknown', notes: 'Dissolution testing ordered.' } },
      investigation: { method: 'none', rootCauseCategory: 'human', rootCauseStatement: 'Operator error.', closedOn: '2026-11-13' },
      capa: { actions: [{ type: 'corrective', description: 'Retrain the operator.', ownerFunction: 'Production supervisor', dueOn: '2026-11-30', status: 'planned' }] },
    }),
    documents: [doc('deviation_report', 5), doc('evidence', 6)],
    submittedAt: new Date('2026-11-16T09:30:00Z'),
  },
};

/** Spanish, proposed minor with patient impact and a distributed batch, investigated for 41 days. Submits, with findings. */
const esMinorDistributed: SyntheticCase = {
  id: 'es-minor-distributed',
  input: {
    content: caseContentV1.parse({
      header: { externalReference: 'DESV-2026-052', title: 'Prospecto de una versión anterior', language: 'es' },
      event: {
        occurredOn: '2026-07-20',
        detectedOn: '2026-08-03',
        recordedOn: '2026-08-04',
        detectionMethod: 'complaint',
        areaOrProcess: 'Acondicionamiento secundario',
        description: 'Una farmacia comunica que el prospecto no recoge la última actualización de seguridad.',
        immediateActions: [{ description: 'Bloqueo del stock restante en almacén.', takenOn: '2026-08-04' }],
      },
      product: {
        nameOrCode: 'Producto ficticio PF-330',
        batches: [
          { lot: 'PF330-26-040', status: 'distributed' },
          { lot: 'PF330-26-041', status: 'quarantine' },
        ],
        affected: 'yes',
      },
      classification: { proposed: 'minor', justification: 'Error de material de acondicionamiento.' },
      impact: { patient: { answer: 'yes', notes: 'Falta una advertencia nueva.' } },
      investigation: { method: 'fault_tree', rootCauseCategory: 'material', rootCauseStatement: 'Stock antiguo de prospectos sin retirar tras el cambio de versión.', closedOn: '2026-09-13' },
      capa: {
        actions: [{ type: 'corrective', description: 'Retirar el material obsoleto en cada cambio de versión.', ownerFunction: 'Responsable de almacén', dueOn: '2026-10-01', status: 'planned' }],
        effectiveness: { criterion: 'Ningún material obsoleto en las 3 auditorías siguientes.', method: 'Auditoría interna.', plannedOn: '2027-03-01' },
      },
    }),
    documents: [doc('deviation_report', 7), doc('capa_plan', 8)],
    submittedAt: new Date('2026-09-15T11:00:00Z'),
  },
};

/** English: its deviation report is still being extracted (no version of it has text yet) and its SOP has a newer version. Blocked. */
const enDocumentsPending: SyntheticCase = {
  id: 'en-documents-pending',
  input: {
    content: caseContentV1.parse({
      header: { externalReference: 'DEV-2026-219', title: 'Environmental monitoring excursion in grade B', language: 'en' },
      event: {
        occurredOn: '2026-12-01',
        detectedOn: '2026-12-02',
        recordedOn: '2026-12-02',
        detectionMethod: 'environmental_monitoring',
        areaOrProcess: 'Aseptic filling, grade B corridor',
        description: 'A settle plate gave 6 CFU against an action limit of 5.',
        immediateActions: [{ description: 'Additional sampling and cleaning of the corridor.', takenOn: '2026-12-02' }],
      },
      product: { nameOrCode: 'Fictional injectable FI-2', batches: [{ lot: 'FI2-26-300', status: 'quarantine' }], affected: 'unknown' },
      classification: { proposed: 'major', justification: 'Action limit exceeded next to the filling room.' },
      investigation: { method: 'ishikawa', rootCauseCategory: 'environment', rootCauseStatement: 'Door held open during a material transfer.', closedOn: '2026-12-09' },
      capa: {
        actions: [{ type: 'preventive', description: 'Door interlock alarm.', ownerFunction: 'Engineering', dueOn: '2027-01-31', status: 'planned' }],
        effectiveness: { criterion: 'No excursion in the corridor for 3 months.', method: 'Trend review.', plannedOn: '2027-04-30' },
      },
    }),
    documents: [doc('deviation_report', 9, { state: 'extracting', latestVersionId: null }), doc('sop', 10, { latestVersionId: id(11) })],
    submittedAt: new Date('2026-12-10T09:00:00Z'),
  },
};

/**
 * Legacy `critical-gap`: a major temperature excursion with no investigation, root cause, impact or
 * CAPA, and no documents. The legacy marked it blocking; here it is blocked.
 */
const legacyCriticalGap: SyntheticCase = {
  id: 'legacy-critical-gap',
  input: {
    content: caseContentV1.parse({
      header: { title: 'Synthetic deviation with missing investigation evidence', language: 'en' },
      event: {
        description:
          'A synthetic temperature excursion was observed on 14 August 2026 during storage of a fictional human medicinal product batch. No investigation, root-cause assessment, product-impact assessment, proposed CAPA, or effectiveness check has been provided.',
      },
      classification: { proposed: 'major' },
    }),
    documents: [],
    submittedAt: new Date('2026-08-20T09:00:00Z'),
  },
};

/**
 * Legacy `valid-package`, completed with what its summary states (dates, the sensor drift, CAPA-03
 * and its effectiveness window) and the deviation report the legacy did not model; its roles
 * investigation, evidence and proposed_capa become investigation_report, evidence and capa_plan.
 * It passes with nothing to report.
 */
const legacyValidPackage: SyntheticCase = {
  id: 'legacy-valid-package',
  input: {
    content: caseContentV1.parse({
      header: { title: 'Complete synthetic deviation package v2.6', language: 'en' },
      event: {
        occurredOn: '2026-08-14',
        detectedOn: '2026-08-14',
        recordedOn: '2026-08-14',
        detectionMethod: 'equipment_alarm',
        areaOrProcess: 'Cold room storage',
        description:
          'The fictional refrigerator door opened at 09:12 on 2026-08-14; product temperature exceeded 8.0 °C from 09:13 to 09:30, peaked at 8.4 °C, and the alarm occurred at 09:29.',
        immediateActions: [{ description: 'Door closed and the batch held pending the stability assessment.', takenOn: '2026-08-14' }],
      },
      product: { nameOrCode: 'Fictional human medicinal product', affected: 'no' },
      classification: { proposed: 'major', justification: 'Storage condition outside the approved range.' },
      impact: {
        quality: { answer: 'no', notes: 'Within the controlled surrogate stability allowance.' },
        patient: { answer: 'no' },
        otherBatches: { answer: 'no', notes: '12 comparable door sensors evaluated, none out of limit.' },
      },
      investigation: {
        method: 'other',
        rootCauseCategory: 'equipment',
        rootCauseStatement: 'Door-sensor calibration interval drift: as-found offset -2.7 °C, as-left +0.1 °C against a ±0.5 °C criterion.',
        closedOn: '2026-08-16',
      },
      capa: {
        actions: [{ type: 'corrective', description: 'CAPA-03: calibration interval from 12 to 6 months.', ownerFunction: 'Engineering', dueOn: '2026-08-16', status: 'completed', completedOn: '2026-08-16' }],
        effectiveness: {
          criterion: 'Zero recurring alarms and weekly offset checks within limits.',
          method: 'Weekly checks from 2026-08-17 to 2026-09-15.',
          plannedOn: '2026-09-15',
        },
      },
    }),
    documents: [doc('deviation_report', 12), doc('investigation_report', 13), doc('evidence', 14), doc('capa_plan', 15)],
    submittedAt: new Date('2026-09-16T09:00:00Z'),
  },
};

/**
 * The content of `es-minor-complete` without its effectiveness check: it submits and fails one rule,
 * `capa_effectiveness`, so an evaluation of it has a rule's finding.
 */
export const WITHOUT_EFFECTIVENESS: CaseContentV1 = caseContentV1.parse({ ...esMinorComplete.input.content, capa: { ...esMinorComplete.input.content.capa, effectiveness: {} } });

export const SYNTHETIC_CASES: readonly SyntheticCase[] = [
  esMinorComplete,
  enEarlyDraft,
  esDatesAndCapa,
  enHumanError,
  esMinorDistributed,
  enDocumentsPending,
  legacyCriticalGap,
  legacyValidPackage,
];