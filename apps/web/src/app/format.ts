import type { Locale } from '@mezq/contracts';

const TAGS: Record<Locale, string> = { es: 'es-ES', en: 'en-GB' };

/** A date and time in the interface language, in the browser's time zone. */
export function formatDateTime(locale: Locale, iso: string): string {
  return new Intl.DateTimeFormat(TAGS[locale], { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));
}

/** An instant as the manifestation of a signature shows it (§11.50) and the audit trail repeats it: explicit UTC, to the second. */
export function utcInstant(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : `${date.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

/** A calendar day (YYYY-MM-DD, a case's dates) in the interface language, without any time zone shifting it. */
export function formatDay(locale: Locale, day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? day : new Intl.DateTimeFormat(TAGS[locale], { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
}

export function formatNumber(locale: Locale, value: number): string {
  return new Intl.NumberFormat(TAGS[locale]).format(value);
}

/** Page numbers as a person lists them, a run of them as a range: «2, 5–7 y 9». */
export function formatPages(locale: Locale, pages: readonly number[]): string {
  const ranges: [number, number][] = [];
  for (const page of [...new Set(pages)].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && page === last[1] + 1) last[1] = page;
    else ranges.push([page, page]);
  }
  return new Intl.ListFormat(TAGS[locale]).format(ranges.map(([from, to]) => (from === to ? String(from) : `${from}–${to}`)));
}

/** Names joined as a sentence lists them: «Impacto, Causa raíz y CAPA». */
export const formatList = (locale: Locale, names: readonly string[]): string => new Intl.ListFormat(TAGS[locale]).format(names);

/** Whole micro-USD as dollars with cents, in the interface language. */
export function formatUsd(locale: Locale, microUsd: number): string {
  return new Intl.NumberFormat(TAGS[locale], { style: 'currency', currency: 'USD' }).format(microUsd / 1_000_000);
}

/** A file size in bytes, KB or MB (powers of 1024, as the 50 MB upload limit counts them). */
export function formatBytes(locale: Locale, bytes: number): string {
  const [value, unit] = bytes < 1024 ? [bytes, 'byte'] : bytes < 1024 * 1024 ? [bytes / 1024, 'kilobyte'] : [bytes / (1024 * 1024), 'megabyte'];
  return new Intl.NumberFormat(TAGS[locale], { style: 'unit', unit, unitDisplay: unit === 'byte' ? 'long' : 'short', maximumFractionDigits: unit === 'byte' ? 0 : 1 }).format(value);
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
