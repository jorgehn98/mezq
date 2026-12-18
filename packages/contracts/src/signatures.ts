import type { Locale } from './locale.ts';

// The meanings of Mezq's two electronic signatures and the declaration under them (stage E5,
// decision 0017, REV-D3). The one exception to «texts live in apps/web/src/i18n» (DESIGN.md §12):
// what the dialog shows, what the server stores with the signature and what the PDF prints have to
// be the same words. Neither signature closes the deviation, approves the investigation or the CAPA
// or releases any batch: it signs the AI-assisted QA review.

/** Version 1 is a draft: the legal review of E7 may change it, and a change is a new version. */
export const SIGNATURE_TEXT_STATUS = 'draft_pending_legal_review';

export const SIGNATURE_MEANING_CODES = ['qa_review_reviewed', 'qa_review_approved'] as const;
export type SignatureMeaningCode = (typeof SIGNATURE_MEANING_CODES)[number];

/** What a meaning names: the case's reference (`DEV-0001`) and the revision's number. */
export type SignatureMeaningParams = { ref: string; n: number };
export type SignatureMeaningText = { label: string; text: (params: SignatureMeaningParams) => string };
/** One version of a meaning, with `en` of exactly the shape of `es`. */
export type SignatureMeaning = { version: number } & Record<Locale, SignatureMeaningText>;

/**
 * The current version of each meaning. Changing a word is a new version (a test pins the SHA-256 of
 * each version's texts): a stored signature keeps its code, version, locale and filled text, and the
 * PDF prints its translation from the same code and version. Version 2 keeps version 1 beside it.
 */
export const SIGNATURE_MEANINGS = {
  qa_review_reviewed: {
    version: 1,
    es: {
      label: 'Revisado por',
      text: ({ ref, n }) =>
        `Declaro que he revisado cada hallazgo de la revisión QA asistida del expediente ${ref}, revisión ${n}, y hago mías las decisiones registradas. Esta firma no cierra la desviación, no aprueba la investigación ni la CAPA y no certifica ni libera ningún lote.`,
    },
    en: {
      label: 'Reviewed by',
      text: ({ ref, n }) =>
        `I confirm that I have reviewed every finding of the AI-assisted QA review of record ${ref}, revision ${n}, and I take responsibility for the recorded decisions. This signature does not close the deviation, approve the investigation or CAPA, or certify or release any batch.`,
    },
  },
  qa_review_approved: {
    version: 1,
    es: {
      label: 'Aprobado por',
      text: ({ ref, n }) =>
        `Apruebo la revisión QA asistida del expediente ${ref}, revisión ${n}: he revisado los hallazgos y las decisiones registradas. Esta firma no cierra la desviación, no aprueba la investigación ni la CAPA en el sistema de calidad de la organización y no certifica ni libera ningún lote.`,
    },
    en: {
      label: 'Approved by',
      text: ({ ref, n }) =>
        `I approve the AI-assisted QA review of record ${ref}, revision ${n}: I have reviewed the findings and the recorded decisions. This signature does not close the deviation, approve the investigation or CAPA in the organisation's quality system, or certify or release any batch.`,
    },
  },
} as const satisfies Record<SignatureMeaningCode, SignatureMeaning>;

/** Shown under the meaning in the signature dialog; each signature stores its version. */
export const SIGNATURE_DECLARATION = {
  version: 1,
  es: 'Esta firma electrónica tiene para mí el mismo valor que mi firma manuscrita.',
  en: 'This electronic signature is the legally binding equivalent of my handwritten signature.',
} as const satisfies { version: number } & Record<Locale, string>;

/**
 * The filled text of a meaning in a locale, by its code and version: what the dialog shows, the
 * signature stores and the PDF prints (or translates). Throws for a version Mezq does not hold.
 */
export function signatureMeaningText(code: SignatureMeaningCode, version: number, locale: Locale, params: SignatureMeaningParams): string {
  const meaning: SignatureMeaning = SIGNATURE_MEANINGS[code];
  if (meaning.version !== version) throw new RangeError(`no version ${version} of the signature meaning ${code}`);
  return meaning[locale].text(params);
}