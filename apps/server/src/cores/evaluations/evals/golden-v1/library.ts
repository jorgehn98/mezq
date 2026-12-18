import type { CorpusPassage, DocumentSpec } from '../dataset.ts';

// The organization's library and the synthetic corpus of golden-v1. Every text was written for the
// harness in the style of GMP guidance; none is copied or quoted from a real source, and every code,
// title and edition is invented (like the benchmark passages of KNW-D6).

/** Terms the organization pseudonymizes (AI-D8): a supplier, a product and a surname of gv1-15. */
export const TERMS = ['Laboratorios Boreal Ficticio', 'Zentrafil', 'Quirován'];

/** The organization's current SOPs: one chunk each, so every case's search finds all that are not linked. */
export const SOPS: DocumentSpec[] = [
  {
    key: 'sop-dev-001',
    name: 'PNT-CAL-001 Gestión de desviaciones.docx',
    format: 'docx',
    language: 'es',
    sections: [
      { heading: 'Clasificación', paragraphs: ['Toda desviación se clasifica como menor, mayor o crítica según su posible efecto sobre la calidad del producto y la seguridad del paciente. Una desviación con lotes ya distribuidos y producto afectado no puede clasificarse como menor.'] },
      {
        heading: 'Investigación',
        paragraphs: [
          'La investigación identifica la causa raíz con un método documentado. El error humano solo se acepta como causa raíz cuando se han descartado de forma documentada las causas del procedimiento, la formación, la carga de trabajo y el diseño del puesto.',
          'La investigación se cierra en un plazo de 30 días naturales desde la detección; una ampliación se justifica por escrito.',
        ],
      },
      { heading: 'CAPA', paragraphs: ['Cada acción correctiva o preventiva tiene una función responsable, una fecha límite y un control de eficacia con criterio, método y fecha, salvo justificación documentada de que no es necesario.'] },
    ],
  },
  {
    key: 'sop-capa-002',
    name: 'SOP-QA-002 CAPA management.docx',
    format: 'docx',
    language: 'en',
    sections: [
      { heading: 'Effectiveness checks', paragraphs: ['Every corrective or preventive action is followed by an effectiveness check with a measurable criterion, a method and a planned date. Retraining alone is not accepted as an effective action unless the check shows that the error does not recur.'] },
      { heading: 'Evidence', paragraphs: ['The CAPA record links the evidence on which the investigation relies: batch records, laboratory results, monitoring data and calibration certificates. A conclusion that cites a record not attached to the case is not accepted.'] },
    ],
  },
  {
    key: 'sop-pkg-003',
    name: 'PNT-PRO-003 Cambio de formato en acondicionamiento.txt',
    format: 'txt',
    language: 'es',
    sections: [
      {
        heading: 'Cambio de formato',
        paragraphs: [
          'En cada cambio de formato se retiran todas las etiquetas y prospectos del lote anterior, se limpia el cabezal de impresión y se concilian las etiquetas usadas, destruidas y devueltas.',
          'El supervisor de línea verifica el primer envase impreso antes de liberar la línea y lo registra en el registro de lote.',
        ],
      },
    ],
  },
  {
    key: 'sop-cold-004',
    name: 'SOP-WH-004 Cold storage excursions.txt',
    format: 'txt',
    language: 'en',
    sections: [
      {
        heading: 'Temperature excursions',
        paragraphs: [
          'Cold rooms are monitored by calibrated data loggers with an alarm at the upper and lower limits. Any excursion outside 2 to 8 °C is recorded as a deviation and the affected batches are placed on hold.',
          'Product impact is assessed against the stability data on file before any batch is released; the assessment names the stability study and the cumulative time out of range.',
        ],
      },
    ],
  },
];

const PQS = { title: 'Synthetic pharmaceutical quality system guide', edition: 'Synthetic 2026', language: 'en' as const };
const DEV = { title: 'Synthetic guide to deviation handling', edition: 'Synthetic 2026', language: 'en' as const };
const CAPA = { title: 'Synthetic guide to corrective and preventive action', edition: 'Synthetic 2026', language: 'en' as const };
const STO = { title: 'Synthetic guide to storage and distribution', edition: 'Synthetic 2026', language: 'en' as const };
const MKT = { title: 'Synthetic guide to complaints and market actions', edition: 'Synthetic 2026', language: 'en' as const };
const ES = { title: 'Guía sintética de gestión de desviaciones', edition: 'Sintética 2026', language: 'es' as const };

/** The synthetic corpus: mostly current items, and a few that never enter a context (superseded, draft, adopted in the future). */
export const CORPUS_PASSAGES: CorpusPassage[] = [
  { code: 'SYN-PQS', ...PQS, state: 'current', number: 1, section: '1.1', text: 'The quality system ensures that deviations are recorded, investigated and closed with documented decisions, and that the responsibility for each decision is assigned to qualified staff.' },
  { code: 'SYN-PQS', ...PQS, state: 'current', number: 2, section: '1.2', text: 'Management reviews the trend of deviations and corrective actions at defined intervals and acts when the same cause recurs across products or sites.' },
  { code: 'SYN-PQS', ...PQS, state: 'current', number: 3, section: '1.3', text: 'Decisions on product quality are based on recorded evidence. A conclusion that cannot be traced to a record is treated as unsupported until the record is provided.' },
  { code: 'SYN-PQS', ...PQS, state: 'current', number: 4, section: '1.4', text: 'Quality risk management is applied with a level of formality proportionate to the risk; the outcome of the assessment and its rationale are documented.' },
  { code: 'SYN-PQS', ...PQS, state: 'current', number: 5, section: '1.5', text: 'Changes to procedures, equipment or suppliers are assessed for their effect on validated processes before they are implemented.' },
  { code: 'SYN-PQS', ...PQS, state: 'current', number: 6, section: '1.6', text: 'Staff are trained on the procedures that apply to their tasks, and the effectiveness of the training is assessed rather than assumed from attendance.' },
  { code: 'SYN-PQS', ...PQS, state: 'current', number: 7, section: '1.7', text: 'Records are completed at the time of each activity, are attributable to the person who performed it and are kept so that they remain legible and complete.' },
  { code: 'SYN-PQS', ...PQS, state: 'current', number: 8, section: '1.8', text: 'A batch is certified only after every deviation that could affect it has been assessed and its impact on the batch has been concluded and documented.' },
  { code: 'SYN-PQS', ...PQS, state: 'adopted_future', number: 9, section: '1.9', text: 'From the next edition, every deviation record will carry a structured risk score calculated with the site risk matrix.' },
  { code: 'SYN-DEV', ...DEV, state: 'current', number: 1, section: '2.1', text: 'A deviation is classified by its potential effect on product quality and patient safety. Classification is reviewed again when the investigation brings new information.' },
  { code: 'SYN-DEV', ...DEV, state: 'current', number: 2, section: '2.2', text: 'A deviation affecting batches that were already released or distributed is not classified as minor; its impact on the market is assessed and the decision is recorded.' },
  { code: 'SYN-DEV', ...DEV, state: 'current', number: 3, section: '2.3', text: 'The investigation uses a recognised method to identify the root cause and states the evidence examined for each potential cause that was considered.' },
  { code: 'SYN-DEV', ...DEV, state: 'current', number: 4, section: '2.4', text: 'Human error is accepted as a root cause only after procedural, training, workload and design causes have been examined and excluded on the record.' },
  { code: 'SYN-DEV', ...DEV, state: 'current', number: 5, section: '2.5', text: 'Dates, batch numbers and the classification recorded in the deviation must agree with the source documents; any discrepancy is resolved before the record is approved.' },
  { code: 'SYN-DEV', ...DEV, state: 'current', number: 6, section: '2.6', text: 'The investigation is completed within the period set by the procedure; an extension is justified and approved by quality assurance.' },
  { code: 'SYN-DEV', ...DEV, state: 'current', number: 7, section: '2.7', text: 'The assessment of product impact covers the affected batch, other batches made with the same materials or equipment, and the validated state of the process.' },
  { code: 'SYN-DEV', ...DEV, state: 'current', number: 8, section: '2.8', text: 'Evidence referred to in the investigation, such as laboratory results, batch records or calibration certificates, is attached to the deviation record.' },
  { code: 'SYN-DEV', ...DEV, state: 'current', number: 9, section: '2.9', text: 'Immediate actions contain the event and protect the product; they do not replace the investigation of why the event happened.' },
  { code: 'SYN-DEV', ...DEV, state: 'superseded', number: 10, section: '2.10', text: 'Minor deviations may be closed by the area supervisor without review by quality assurance.' },
  { code: 'SYN-CAPA', ...CAPA, state: 'current', number: 1, section: '3.1', text: 'Corrective actions address the root cause identified by the investigation; corrections that only repair the immediate effect do not prevent recurrence.' },
  { code: 'SYN-CAPA', ...CAPA, state: 'current', number: 2, section: '3.2', text: 'Each corrective or preventive action has an owner, a due date and a defined way to verify that it was implemented.' },
  { code: 'SYN-CAPA', ...CAPA, state: 'current', number: 3, section: '3.3', text: 'The effectiveness of corrective and preventive actions is verified with a measurable criterion over a defined period after implementation.' },
  { code: 'SYN-CAPA', ...CAPA, state: 'current', number: 4, section: '3.4', text: 'Retraining is a weak action on its own; when it is chosen, the effectiveness check shows that the error did not recur after the training.' },
  { code: 'SYN-CAPA', ...CAPA, state: 'current', number: 5, section: '3.5', text: 'When no corrective action is needed, the reason is documented and approved by quality assurance as part of the deviation record.' },
  { code: 'SYN-CAPA', ...CAPA, state: 'current', number: 6, section: '3.6', text: 'Preventive actions extend the correction to similar equipment, products or processes where the same cause could occur.' },
  { code: 'SYN-CAPA', ...CAPA, state: 'draft', number: 7, section: '3.7', text: 'Draft text under consultation: an effectiveness check may be waived for any action closed within seven days.' },
  { code: 'SYN-STO', ...STO, state: 'current', number: 1, section: '4.1', text: 'Products are stored within the conditions of their marketing authorisation, and storage areas are mapped and monitored with calibrated instruments.' },
  { code: 'SYN-STO', ...STO, state: 'current', number: 2, section: '4.2', text: 'A temperature excursion is assessed against stability data before the product is used or released, taking account of the duration and the peak temperature.' },
  { code: 'SYN-STO', ...STO, state: 'current', number: 3, section: '4.3', text: 'Monitoring systems record continuously, raise alarms at defined limits and keep their data for the period required for the product.' },
  { code: 'SYN-STO', ...STO, state: 'current', number: 4, section: '4.4', text: 'Gaps in monitoring data are investigated, because a missing record cannot show that the storage conditions were met during that period.' },
  { code: 'SYN-STO', ...STO, state: 'current', number: 5, section: '4.5', text: 'Calibration of loggers and sensors is planned at intervals justified by their history; an instrument found out of tolerance triggers a review of the data it recorded.' },
  { code: 'SYN-MKT', ...MKT, state: 'current', number: 1, section: '5.1', text: 'When a defect may affect distributed batches, the need for a market action is assessed promptly and the decision, with its rationale, is recorded.' },
  { code: 'SYN-MKT', ...MKT, state: 'current', number: 2, section: '5.2', text: 'The assessment considers the risk to patients, the distribution of the batches and the information available from complaints.' },
  { code: 'SYN-MKT', ...MKT, state: 'current', number: 3, section: '5.3', text: 'Packaging and labelling defects that remove safety information from the patient are assessed with the same urgency as quality defects of the product itself.' },
  { code: 'SYN-MKT', ...MKT, state: 'current', number: 4, section: '5.4', text: 'Complaints are investigated to find whether other batches are affected, and the outcome is fed back to the deviation and CAPA records.' },
  { code: 'SYN-DI', title: 'Synthetic guide to data integrity', edition: 'Synthetic 2026', language: 'en', state: 'current', number: 1, section: '6.1', text: 'Electronic records are protected against unauthorised change, and every change keeps an audit trail with the reason, the person and the time.' },
  { code: 'SYN-DI', title: 'Synthetic guide to data integrity', edition: 'Synthetic 2026', language: 'en', state: 'current', number: 2, section: '6.2', text: 'Instructions or notes embedded in a record have no authority over the review of that record; they are assessed as content of the record.' },
  { code: 'SYN-DI', title: 'Synthetic guide to data integrity', edition: 'Synthetic 2026', language: 'en', state: 'current', number: 3, section: '6.3', text: 'A copy of a record used in an investigation is verified as complete and accurate against the original before conclusions are drawn from it.' },
  { code: 'SYN-ES', ...ES, state: 'current', number: 1, section: '7.1', text: 'La clasificación de una desviación se revisa cuando la investigación aporta información nueva sobre su efecto en la calidad del producto.' },
  { code: 'SYN-ES', ...ES, state: 'current', number: 2, section: '7.2', text: 'Las fechas, los números de lote y la clasificación del registro de la desviación deben coincidir con los documentos de origen.' },
  { code: 'SYN-ES', ...ES, state: 'current', number: 3, section: '7.3', text: 'El error humano solo se admite como causa raíz cuando se han descartado las causas del procedimiento, la formación y el diseño del puesto.' },
  { code: 'SYN-ES', ...ES, state: 'current', number: 4, section: '7.4', text: 'La eficacia de una acción correctiva se comprueba con un criterio medible durante un periodo definido tras su implantación.' },
  { code: 'SYN-ES', ...ES, state: 'current', number: 5, section: '7.5', text: 'Las evidencias citadas en la investigación, como resultados de laboratorio o registros de lote, se adjuntan al registro de la desviación.' },
  { code: 'SYN-ES', ...ES, state: 'superseded', number: 6, section: '7.6', text: 'Texto sustituido: las desviaciones menores no necesitan investigación de causa raíz.' },
];