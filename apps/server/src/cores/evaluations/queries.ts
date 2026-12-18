import type { CaseContentV1 } from '@mezq/contracts/cases';
import { sha256Hex } from '../../kernel/hash.ts';

/** The version of the retrieval: the queries below, the sources, their caps and their order (EVL-D3). */
export const RETRIEVAL_VERSION = 'retrieval-1';

export const QUERY_DIMENSIONS = ['event', 'classification', 'root_cause', 'capa', 'effectiveness', 'market'] as const;
export type QueryDimension = (typeof QUERY_DIMENSIONS)[number];

/** knowledge.search takes queries of 1 to 1000 characters (UTF-16 units, as String#length counts). */
export const MAX_QUERY_LENGTH = 1000;

export type RetrievalQuery = { id: QueryDimension; dimension: QueryDimension; text: string; sha256: string };

// Words of a value in Spanish and English: the corpus and the library hold both languages.
const CLASSIFICATION_WORDS = { minor: 'menor minor', major: 'mayor major', critical: 'crítica critical' } as const;
const METHOD_WORDS = {
  five_whys: '5 porqués five whys',
  ishikawa: 'Ishikawa espina de pescado fishbone',
  fault_tree: 'árbol de fallos fault tree',
  fmea: 'AMFE FMEA',
  other: '',
  none: '',
} as const;
const CATEGORY_WORDS = {
  human: 'error humano human error',
  equipment: 'equipo equipment',
  method: 'método procedimiento method procedure',
  material: 'material',
  environment: 'entorno ambiente environment',
  measurement: 'medición measurement',
  unknown: '',
} as const;
const AREA_WORDS = {
  quality: 'calidad del producto product quality',
  patient: 'seguridad del paciente patient safety',
  marketingAuthorization: 'autorización de comercialización marketing authorisation',
  validation: 'estado validado validation',
  otherBatches: 'otros lotes other batches',
} as const;
const ANSWER_WORDS = { yes: 'sí yes', no: 'no', unknown: 'desconocido unknown' } as const;

/** Everything on one line: one space between words, none at the ends. */
const clean = (parts: readonly (string | null | undefined)[]) =>
  parts
    .filter((p): p is string => typeof p === 'string' && p.trim() !== '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

/** The query cut to MAX_QUERY_LENGTH at the last space before it (or hard, with no space), never inside a surrogate pair. */
function cap(text: string): string {
  if (text.length <= MAX_QUERY_LENGTH) return text;
  let cut = text.slice(0, MAX_QUERY_LENGTH);
  const space = cut.lastIndexOf(' ');
  if (space > 0) cut = cut.slice(0, space);
  else if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut.trimEnd();
}

/**
 * The retrieval queries of a case (stage E4, «Recuperación»): code templates, no LLM. Each starts
 * with fixed keywords of its dimension in Spanish and English, then the case's own words for it, cut
 * to 1000 characters. A dimension whose fields are all blank gives no query (keywords alone would
 * find the same passages for every case); `market` exists only with released or distributed batches.
 * The same content always gives the same queries.
 */
export function queriesFor(content: CaseContentV1): RetrievalQuery[] {
  const { event, product, classification, impact, investigation, capa } = content;
  const queries: [QueryDimension, string, string][] = [];
  const add = (dimension: QueryDimension, keywords: string, data: readonly (string | null | undefined)[]) => {
    const text = clean(data);
    if (text !== '') queries.push([dimension, keywords, text]);
  };

  add('event', 'desviación suceso deviation event', [content.header.title, event.description]);

  // A fixed order, not the object's keys: content read back from JSONB has its keys in another order.
  const impacts = (Object.keys(AREA_WORDS) as (keyof typeof AREA_WORDS)[]).flatMap((area) => {
    const { answer, notes } = impact[area];
    return answer === null && notes === null ? [] : [AREA_WORDS[area], answer && ANSWER_WORDS[answer], notes];
  });
  add('classification', 'clasificación de la desviación impacto deviation classification impact assessment', [
    classification.proposed && CLASSIFICATION_WORDS[classification.proposed],
    classification.justification,
    ...impacts,
  ]);

  add('root_cause', 'investigación causa raíz investigation root cause', [
    investigation.method && METHOD_WORDS[investigation.method],
    investigation.rootCauseCategory && CATEGORY_WORDS[investigation.rootCauseCategory],
    investigation.rootCauseStatement,
    investigation.systemicCausesExcluded,
  ]);

  add('capa', 'acción correctiva y preventiva CAPA corrective and preventive action', capa.actions.map((a) => a.description));

  add('effectiveness', 'verificación de la eficacia de la CAPA CAPA effectiveness check', [
    capa.effectiveness.criterion,
    capa.effectiveness.method,
    capa.effectiveness.notNeededJustification,
  ]);

  const shipped = product.batches.filter((b) => b.status === 'released' || b.status === 'distributed');
  if (shipped.length > 0) {
    add('market', 'lotes liberados distribuidos acción de mercado retirada released distributed batches market action recall', [
      product.nameOrCode,
      ...shipped.flatMap((b) => [b.lot, b.status === 'released' ? 'liberado released' : 'distribuido distributed']),
      product.marketActionAssessment,
    ]);
  }

  return queries.map(([dimension, keywords, data]) => {
    const text = cap(`${keywords}: ${data}`);
    return { id: dimension, dimension, text, sha256: sha256Hex(text) };
  });
}