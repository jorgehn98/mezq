/** Interface languages. Public pages carry it in the URL (`/es`, `/en`); `es` is the default. */
export const LOCALES = ['es', 'en'] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'es';
