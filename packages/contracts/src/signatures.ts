import type { Locale } from './locale.ts';

// The meanings of Mezq's two electronic signatures and the declaration under them (stage E5,
// decision 0017, REV-D3). The web's one exception to «texts live in apps/web/src/i18n» (DESIGN.md
// §12): what the dialog shows, what the server stores with the signature and what the PDF prints
// have to be the same words. Neither signature closes the deviation, approves the investigation or
// the CAPA or releases any batch: it signs the AI-assisted QA review.

/** Version 1 is a draft: the legal review of E7 may change it, and a change is a new version. */
export const SIGNATURE_TEXT_STATUS = 'draft_pending_legal_review';

export const SIGNATURE_MEANING_CODES = ['qa_review_reviewed', 'qa_review_approved'] as const;
export type SignatureMeaningCode = (typeof SIGNATURE_MEANING_CODES)[number];

/** What a meaning names: the case's reference (`DEV-0001`) and the revision's number. */
export type SignatureMeaningParams = { ref: string; n: number };
export type SignatureMeaningText = { label: string; text: (params: SignatureMeaningParams) => string };
/** One version of a meaning, with `en` of exactly the shape of `es`. */
export type SignatureMeaningVersion = Record<Locale, SignatureMeaningText>;

/**
 * Every version of each meaning, by code and version. Changing a word is a new version beside the
 * old ones, never an edit (a test pins the SHA-256 of each version's words): a stored signature
 * keeps its code, version, locale and filled text, and the PDF prints its translation, or prints
 * it again, from the same code and version.
 */
export const SIGNATURE_MEANINGS = {
  qa_review_reviewed: {
    1: {
      es: {
        label: 'Revisado por',
        text: ({ ref, n }) =>
          `Declaro que he revisado cada hallazgo de la revisión QA asistida por IA del expediente ${ref}, revisión ${n}, y hago mías las decisiones registradas. Esta firma no cierra la desviación, no aprueba la investigación ni la CAPA y no certifica ni libera ningún lote.`,
      },
      en: {
        label: 'Reviewed by',
        text: ({ ref, n }) =>
          `I confirm that I have reviewed every finding of the AI-assisted QA review of record ${ref}, revision ${n}, and I take responsibility for the recorded decisions. This signature does not close the deviation, approve the investigation or CAPA, or certify or release any batch.`,
      },
    },
  },
  qa_review_approved: {
    1: {
      es: {
        label: 'Aprobado por',
        text: ({ ref, n }) =>
          `Apruebo la revisión QA asistida por IA del expediente ${ref}, revisión ${n}: he revisado los hallazgos y las decisiones registradas. Esta firma no cierra la desviación, no aprueba la investigación ni la CAPA en el sistema de calidad de la organización y no certifica ni libera ningún lote.`,
      },
      en: {
        label: 'Approved by',
        text: ({ ref, n }) =>
          `I approve the AI-assisted QA review of record ${ref}, revision ${n}: I have reviewed the findings and the recorded decisions. This signature does not close the deviation, approve the investigation or CAPA in the organisation's quality system, or certify or release any batch.`,
      },
    },
  },
} as const satisfies Record<SignatureMeaningCode, Record<number, SignatureMeaningVersion>>;

/** The version a new signature of each meaning uses. */
export const SIGNATURE_MEANING_VERSION: Record<SignatureMeaningCode, number> = { qa_review_reviewed: 1, qa_review_approved: 1 };

/**
 * Every version of the declaration shown under the meaning, by version: the same statement in both
 * languages, in the words of 21 CFR 11.100(c). Each signature stores the version it showed.
 */
export const SIGNATURE_DECLARATIONS = {
  1: {
    es: 'Esta firma electrónica es el equivalente jurídicamente vinculante de mi firma manuscrita.',
    en: 'This electronic signature is the legally binding equivalent of my handwritten signature.',
  },
} as const satisfies Record<number, Record<Locale, string>>;
export const SIGNATURE_DECLARATION_VERSION = 1;

/** One version of a meaning, or a RangeError for a version Mezq does not hold. */
export function signatureMeaning(code: SignatureMeaningCode, version: number): SignatureMeaningVersion {
  const versions: Record<number, SignatureMeaningVersion | undefined> = SIGNATURE_MEANINGS[code];
  return versions[version] ?? fail(`no version ${version} of the signature meaning ${code}`);
}

/** The filled text of a meaning in a locale, by its code and version: what the dialog shows, the signature stores and the PDF prints (or translates). */
export function signatureMeaningText(code: SignatureMeaningCode, version: number, locale: Locale, params: SignatureMeaningParams): string {
  return signatureMeaning(code, version)[locale].text(params);
}

/** One version of the declaration in a locale, or a RangeError for a version Mezq does not hold. */
export function signatureDeclaration(version: number, locale: Locale): string {
  const versions: Record<number, Record<Locale, string> | undefined> = SIGNATURE_DECLARATIONS;
  return (versions[version] ?? fail(`no version ${version} of the signature declaration`))[locale];
}

function fail(message: string): never {
  throw new RangeError(message);
}