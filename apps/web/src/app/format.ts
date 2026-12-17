import type { Locale } from '@mezq/contracts';

const TAGS: Record<Locale, string> = { es: 'es-ES', en: 'en-GB' };

/** A date and time in the interface language, in the browser's time zone. */
export function formatDateTime(locale: Locale, iso: string): string {
  return new Intl.DateTimeFormat(TAGS[locale], { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));
}

export function formatNumber(locale: Locale, value: number): string {
  return new Intl.NumberFormat(TAGS[locale]).format(value);
}
