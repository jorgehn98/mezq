import { LICENCE_OF, type CorpusAnchorProfile, type CorpusLanguage, type Licence, type Publisher, type RegulatoryState } from '@mezq/contracts/corpus';

/**
 * The V1 sources of the corpus (CRP-D7), from the research carried over to stage E2: the operator
 * loads each one from its official page with the console (docs/guides/corpus.md). Nothing here is
 * downloaded by the server. Every URL, edition and date must be checked again on the official page
 * when loading: the research is from 2026-12-17 and publishers move pages. `url` is the official page
 * of the text; the operator records the exact PDF's URL on the version. `state` is what the research
 * expects the version to be today; the dates entered on load decide it.
 */
export interface V1Source {
  code: string;
  title: string;
  publisher: Publisher;
  licence: Licence;
  attribution: string;
  anchorProfile: CorpusAnchorProfile;
  edition: string;
  language: CorpusLanguage;
  url: string;
  state: RegulatoryState;
  /** Known dates of application, from the research; the rest are read from the text on load. */
  effectiveFrom?: string;
  effectiveTo?: string;
  optional?: boolean;
  note?: string;
}

const EURLEX = { publisher: 'eur-lex', licence: LICENCE_OF['eur-lex'], attribution: '© European Union, https://eur-lex.europa.eu', anchorProfile: 'eurlex-articles', language: 'en' } as const;
const EUDRALEX = {
  publisher: 'european-commission',
  licence: LICENCE_OF['european-commission'],
  attribution: '© European Union, European Commission, EudraLex Volume 4 (CC BY 4.0)',
  anchorProfile: 'eudralex-numbered',
  language: 'en',
  url: 'https://health.ec.europa.eu/medicinal-products/eudralex/eudralex-volume-4_en',
} as const;
// ICH allows reuse if every modification is marked (CRP-D2): the canonical text Mezq extracts is one
// (headers out, lines joined), and the EU Step 5 edition carries EMA's own notice.
const ICH = {
  publisher: 'ich',
  licence: LICENCE_OF.ich,
  attribution: '© ICH. Text extracted and adapted by Mezq (modified) from the EU Step 5 edition published by the European Medicines Agency (© EMA)',
  anchorProfile: 'ich-decimal',
  language: 'en',
} as const;
const eurlex = (celex: string) => `https://eur-lex.europa.eu/legal-content/EN/TXT/PDF/?uri=CELEX:${celex}`;
const ema = (page: string) => `https://www.ema.europa.eu/en/${page}`;

export const V1_SOURCES: readonly V1Source[] = [
  // Law. 2001/83/EC stays current until its repeal takes effect; 2026/2649 replaces it from then.
  { ...EURLEX, code: 'dir-2001-83-consolidated', title: 'Directive 2001/83/EC (consolidated text)', edition: 'Consolidated 2025-01-01', url: eurlex('02001L0083-20250101'), state: 'current', effectiveTo: '2028-12-24', note: 'Title IV (Articles 40 to 53) and Article 111 are the parts used.' },
  { ...EURLEX, code: 'dir-2026-2649', title: 'Directive (EU) 2026/2649', edition: 'OJ 2026-12-03', url: eurlex('32026L2649'), state: 'adopted_future', note: 'In force 2026-12-23; check which articles replace Title IV of 2001/83/EC and when they apply.' },
  { ...EURLEX, code: 'dir-2017-1572', title: 'Commission Directive (EU) 2017/1572 (GMP, medicinal products for human use)', edition: 'OJ 2017-09-16', url: eurlex('32017L1572'), state: 'current', note: 'Check that 2026/2649 keeps it.' },
  { ...EURLEX, code: 'reg-2017-1569', title: 'Commission Delegated Regulation (EU) 2017/1569 (GMP, investigational medicinal products)', edition: 'OJ 2017-09-16', url: eurlex('32017R1569'), state: 'current', note: 'Only for the investigational medicinal products module.' },
  // EudraLex Volume 4, Part I and annexes.
  { ...EUDRALEX, code: 'eudralex-v4-ch1', title: 'EudraLex Vol. 4 Part I, Chapter 1: Pharmaceutical Quality System', edition: 'Revision in force', state: 'current' },
  { ...EUDRALEX, code: 'eudralex-v4-ch4', title: 'EudraLex Vol. 4 Part I, Chapter 4: Documentation', edition: 'Revision in force', state: 'current' },
  { ...EUDRALEX, code: 'eudralex-v4-ch5', title: 'EudraLex Vol. 4 Part I, Chapter 5: Production', edition: 'Revision in force', state: 'current' },
  { ...EUDRALEX, code: 'eudralex-v4-ch6', title: 'EudraLex Vol. 4 Part I, Chapter 6: Quality Control', edition: 'Revision in force', state: 'current' },
  { ...EUDRALEX, code: 'eudralex-v4-ch7', title: 'EudraLex Vol. 4 Part I, Chapter 7: Outsourced Activities', edition: 'Revision in force', state: 'current', optional: true },
  { ...EUDRALEX, code: 'eudralex-v4-ch8', title: 'EudraLex Vol. 4 Part I, Chapter 8: Complaints, Quality Defects and Product Recalls', edition: 'Revision in force', state: 'current' },
  { ...EUDRALEX, code: 'eudralex-v4-annex-1', title: 'EudraLex Vol. 4, Annex 1: Manufacture of Sterile Medicinal Products', edition: 'Revision in force', state: 'current', note: 'For sterile cases.' },
  { ...EUDRALEX, code: 'eudralex-v4-annex-11', title: 'EudraLex Vol. 4, Annex 11: Computerised Systems', edition: 'Revision in force', state: 'current' },
  { ...EUDRALEX, code: 'eudralex-v4-annex-15', title: 'EudraLex Vol. 4, Annex 15: Qualification and Validation', edition: 'Revision in force', state: 'current' },
  { ...EUDRALEX, code: 'eudralex-v4-annex-16', title: 'EudraLex Vol. 4, Annex 16: Certification by a Qualified Person and Batch Release', edition: 'Revision in force', state: 'current' },
  { ...EUDRALEX, code: 'eudralex-v4-annex-19', title: 'EudraLex Vol. 4, Annex 19: Reference and Retention Samples', edition: 'Revised', state: 'current', effectiveFrom: '2026-09-24', optional: true },
  // The 2025 consultation drafts, as drafts: never current, and shown as such.
  { ...EUDRALEX, code: 'eudralex-v4-ch1', title: 'EudraLex Vol. 4 Part I, Chapter 1: Pharmaceutical Quality System', edition: 'Consultation draft 2025', state: 'draft' },
  { ...EUDRALEX, code: 'eudralex-v4-ch4', title: 'EudraLex Vol. 4 Part I, Chapter 4: Documentation', edition: 'Consultation draft 2025', state: 'draft' },
  { ...EUDRALEX, code: 'eudralex-v4-annex-11', title: 'EudraLex Vol. 4, Annex 11: Computerised Systems', edition: 'Consultation draft 2025', state: 'draft' },
  { ...EUDRALEX, code: 'eudralex-v4-annex-22', title: 'EudraLex Vol. 4, Annex 22: Artificial Intelligence', edition: 'Consultation draft 2025', state: 'draft' },
  // ICH, in the EU Step 5 editions EMA publishes (the edition fixes the pagination).
  { ...ICH, code: 'ich-q9-r1', title: 'ICH Q9(R1) Quality Risk Management', edition: 'EU Step 5, Corr. 2', url: ema('ich-q9-quality-risk-management-scientific-guideline'), state: 'current' },
  { ...ICH, code: 'ich-q10', title: 'ICH Q10 Pharmaceutical Quality System', edition: 'EU Step 5', url: ema('ich-q10-pharmaceutical-quality-system-scientific-guideline'), state: 'current' },
  { ...ICH, code: 'ich-q8-r2', title: 'ICH Q8(R2) Pharmaceutical Development', edition: 'EU Step 5', url: ema('ich-q8-r2-pharmaceutical-development-scientific-guideline'), state: 'current', optional: true },
  { ...ICH, code: 'ich-q12', title: 'ICH Q12 Pharmaceutical Product Lifecycle Management', edition: 'EU Step 5', url: ema('ich-q12-technical-regulatory-considerations-pharmaceutical-product-lifecycle-management-scientific-guideline'), state: 'current', optional: true },
  { ...ICH, code: 'ich-q7', title: 'ICH Q7 Good Manufacturing Practice for Active Pharmaceutical Ingredients', edition: 'EU Step 5', url: ema('ich-q7-good-manufacturing-practice-active-pharmaceutical-ingredients-scientific-guideline'), state: 'current', optional: true },
  { ...ICH, code: 'ich-q8-q9-q10-qa', title: 'ICH Q8, Q9 and Q10 Questions and Answers (R5)', edition: 'R5', url: ema('ich-q8-q9-q10-questions-answers-scientific-guideline'), state: 'current' },
  // EMA's questions and answers change often: each load is a dated snapshot (the edition says when).
  {
    code: 'ema-gmp-gdp-qa',
    title: 'EMA Good Manufacturing Practice and Good Distribution Practice: Questions and Answers',
    publisher: 'ema',
    licence: LICENCE_OF.ema,
    attribution: '© European Medicines Agency',
    anchorProfile: 'eudralex-numbered',
    language: 'en',
    edition: 'Snapshot of the day it is loaded (YYYY-MM-DD)',
    url: ema('human-regulatory-overview/research-development/compliance-research-development/good-manufacturing-practice/guidance-good-manufacturing-practice-good-distribution-practice-questions-answers'),
    state: 'current',
    note: 'Its locator is section, question number and snapshot date.',
  },
];