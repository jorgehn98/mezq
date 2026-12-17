import type { Locale } from '@mezq/contracts';

const TAGS: Record<Locale, string> = { es: 'es-ES', en: 'en-GB' };

/** A date and time in the interface language, in the browser's time zone. */
export function formatDateTime(locale: Locale, iso: string): string {
  return new Intl.DateTimeFormat(TAGS[locale], { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));
}

export function formatNumber(locale: Locale, value: number): string {
  return new Intl.NumberFormat(TAGS[locale]).format(value);
}

/**
 * An email short enough for one line of a list (a select's options cannot be truncated by CSS): the
 * domain stays whole and the start of the local part is kept, so the address stays recognisable.
 */
export function shortEmail(email: string, max = 32): string {
  if (email.length <= max) return email;
  const at = email.lastIndexOf('@');
  const domain = at < 0 ? '' : email.slice(at);
  const keep = Math.max(4, max - domain.length - 1);
  return at < 0 ? `${email.slice(0, max - 1)}…` : `${email.slice(0, Math.min(keep, at))}…${domain}`;
}
