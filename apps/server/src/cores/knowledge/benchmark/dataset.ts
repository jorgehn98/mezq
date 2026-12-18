// The embeddings benchmark's data (KNW-D6): short passages in English written for this benchmark in
// the manner of EU GMP guidance (none is quoted from a source), and questions in Spanish as a QA
// reviewer would ask them, each with the one passage that answers it. Recall across languages is
// what the library needs: organizations write in Spanish, the corpus is mostly in English.

export interface Passage {
  id: string;
  text: string;
}

export interface Query {
  text: string;
  /** The passage that answers it. */
  answer: string;
}

export const PASSAGES: readonly Passage[] = [
  { id: 'deviation-record', text: 'Any deviation from approved procedures or instructions should be recorded promptly, investigated and its impact on product quality assessed.' },
  { id: 'deviation-classification', text: 'Deviations are classified as critical, major or minor according to their potential impact on product quality and patient safety.' },
  { id: 'root-cause', text: 'Investigations should use an appropriate level of root cause analysis, such as fishbone diagrams or the five whys, to identify the most likely cause.' },
  { id: 'capa-effectiveness', text: 'The effectiveness of corrective and preventive actions should be monitored and verified after implementation.' },
  { id: 'change-control', text: 'Changes to premises, equipment, processes or documents are evaluated through a formal change control system before they are implemented.' },
  { id: 'cleaning-validation', text: 'Cleaning validation demonstrates that residues of product and cleaning agents are reduced below scientifically justified limits.' },
  { id: 'alcoa', text: 'Records should be attributable, legible, contemporaneous, original and accurate, so that data remain reliable throughout their life cycle.' },
  { id: 'audit-trail', text: 'Computerised systems should keep an audit trail of every change to GMP-relevant data, showing who changed what, when and why.' },
  { id: 'audit-trail-review', text: 'Audit trails should be reviewed regularly as part of routine data review and before batch certification.' },
  { id: 'csv', text: 'Computerised systems used in GMP activities should be validated, with the extent of validation based on a documented risk assessment.' },
  { id: 'e-signature', text: 'Electronic signatures should be permanently linked to their record and include the time and date they were applied.' },
  { id: 'backup', text: 'Data should be backed up regularly, and the ability to restore them should be checked during validation and periodically afterwards.' },
  { id: 'periodic-review', text: 'Computerised systems should be periodically evaluated to confirm that they remain in a valid state and compliant with GMP.' },
  { id: 'qualification', text: 'Equipment qualification proceeds through design, installation, operational and performance qualification before routine use.' },
  { id: 'environmental-monitoring', text: 'Clean areas for sterile manufacturing are monitored for viable and non-viable particles during operation according to a documented programme.' },
  { id: 'contamination-control', text: 'A contamination control strategy should define all critical control points and assess the effectiveness of every control in place.' },
  { id: 'media-fill', text: 'Aseptic processes are validated by process simulation tests in which a growth medium replaces the product.' },
  { id: 'water-system', text: 'Water systems should be designed, operated and monitored to prevent microbial proliferation and to meet the quality required for their use.' },
  { id: 'qp-certification', text: 'Each batch must be certified by a Qualified Person before release for sale, confirming it was manufactured in line with its marketing authorisation.' },
  { id: 'complaints', text: 'All complaints about quality defects should be documented and investigated, and trends reviewed to detect recurring problems.' },
  { id: 'recall', text: 'A recall procedure should allow defective products to be removed from the market promptly and effectively at any time.' },
  { id: 'self-inspection', text: 'Self-inspections should be conducted regularly to monitor the implementation of GMP and to propose corrective measures.' },
  { id: 'supplier-qualification', text: 'Suppliers of starting materials should be qualified and approved, and periodically re-evaluated, including audits where justified.' },
  { id: 'training', text: 'Personnel should receive initial and continuing training relevant to their duties, and its practical effectiveness should be assessed.' },
  { id: 'stability', text: 'An ongoing stability programme monitors the product over its shelf life to detect any stability issue with the marketed formulation.' },
  { id: 'oos', text: 'Out of specification results should be investigated in a documented way, starting with a laboratory investigation before any retest.' },
  { id: 'pqr', text: 'Product quality reviews are conducted annually to verify the consistency of the process and to highlight trends and improvements.' },
  { id: 'risk-management', text: 'Quality risk management evaluates risks to quality based on scientific knowledge and links them ultimately to the protection of the patient.' },
  { id: 'management-review', text: 'Senior management should review the performance of the pharmaceutical quality system periodically and provide the resources it needs.' },
  { id: 'outsourcing', text: 'Outsourced activities should be defined in a written contract that sets out the responsibilities of the contract giver and the contract acceptor.' },
  { id: 'line-clearance', text: 'Before a packaging operation starts, the line and work area should be checked to be clear of materials and documents from the previous operation.' },
  { id: 'reference-samples', text: 'Reference and retention samples of each batch should be kept for at least one year after the expiry date of the batch.' },
  { id: 'sampling', text: 'Starting materials should be sampled following a written procedure, in a way that prevents contamination of the material and the sample.' },
  { id: 'labelling', text: 'Printed packaging materials should be stored securely and issued only against a documented request to prevent mix-ups.' },
  { id: 'temperature-excursion', text: 'Temperature excursions during storage or transport should be assessed for their impact on product quality before the product is used or released.' },
  { id: 'batch-record', text: 'Batch manufacturing records should be completed at the time each action is taken and reviewed before the batch is released.' },
];

export const QUERIES: readonly Query[] = [
  { text: '¿Cómo se debe registrar una desviación de un procedimiento aprobado?', answer: 'deviation-record' },
  { text: 'Criterios para clasificar una desviación como crítica, mayor o menor', answer: 'deviation-classification' },
  { text: 'Métodos para encontrar la causa raíz de una incidencia', answer: 'root-cause' },
  { text: 'Verificar que las acciones CAPA han sido eficaces', answer: 'capa-effectiveness' },
  { text: 'Evaluar un cambio en un equipo antes de implantarlo', answer: 'change-control' },
  { text: 'Límites de residuos después de limpiar los equipos', answer: 'cleaning-validation' },
  { text: 'Principios ALCOA de integridad de datos', answer: 'alcoa' },
  { text: 'Registro de quién modificó un dato y por qué en el sistema informático', answer: 'audit-trail' },
  { text: '¿Cuándo hay que revisar la pista de auditoría?', answer: 'audit-trail-review' },
  { text: 'Alcance de la validación de sistemas informatizados según el riesgo', answer: 'csv' },
  { text: 'Requisitos de la firma electrónica', answer: 'e-signature' },
  { text: 'Copias de seguridad y prueba de restauración de datos', answer: 'backup' },
  { text: 'Revisión periódica del estado validado de un sistema informático', answer: 'periodic-review' },
  { text: 'Fases de cualificación de equipos IQ OQ PQ', answer: 'qualification' },
  { text: 'Monitorización ambiental de partículas en salas limpias estériles', answer: 'environmental-monitoring' },
  { text: 'Estrategia de control de la contaminación', answer: 'contamination-control' },
  { text: 'Simulación del proceso aséptico con medio de cultivo', answer: 'media-fill' },
  { text: 'Evitar la proliferación microbiana en el sistema de agua', answer: 'water-system' },
  { text: '¿Quién certifica el lote antes de su liberación al mercado?', answer: 'qp-certification' },
  { text: 'Investigación y tendencias de reclamaciones de calidad', answer: 'complaints' },
  { text: 'Retirada de producto defectuoso del mercado', answer: 'recall' },
  { text: 'Autoinspecciones periódicas de BPF', answer: 'self-inspection' },
  { text: 'Homologación y auditoría de proveedores de materias primas', answer: 'supplier-qualification' },
  { text: 'Formación continua del personal y su eficacia', answer: 'training' },
  { text: 'Programa de estabilidad durante la vida útil del producto', answer: 'stability' },
  { text: 'Investigación de un resultado fuera de especificaciones', answer: 'oos' },
  { text: 'Revisión anual de la calidad del producto', answer: 'pqr' },
  { text: 'Gestión de riesgos para la calidad y protección del paciente', answer: 'risk-management' },
  { text: 'Contrato escrito para actividades subcontratadas', answer: 'outsourcing' },
  { text: 'Despeje de línea antes de acondicionar', answer: 'line-clearance' },
  { text: '¿Cuánto tiempo se guardan las muestras de retención?', answer: 'reference-samples' },
  { text: 'Excursión de temperatura durante el transporte', answer: 'temperature-excursion' },
];