import { DEFAULT_LOCALE, LOCALES, type Locale } from '@mezq/contracts';
import { useSyncExternalStore } from 'react';
import { useLocation } from 'react-router';
import { en } from './en.ts';
import { es, type Messages } from './es.ts';

export type { Locale, Messages };

/*
 * Typed catalogs instead of i18next: two languages, no runtime loading, and the compiler checks
 * every key (`en` must have exactly the shape of `es`). Interpolation and plurals can use Intl
 * when they are needed.
 */
const catalogs: Record<Locale, Messages> = { es, en };

/** Each language names itself, whatever the interface language is. */
export const LOCALE_NAMES: Record<Locale, string> = { es: 'Español', en: 'English' };

export function messagesFor(locale: Locale): Messages {
  return catalogs[locale];
}

export function localeFromPath(pathname: string): Locale | undefined {
  const segment = pathname.split('/')[1];
  return LOCALES.find((l) => l === segment);
}

// Inside /app the language is a user preference. Until accounts exist it lives in this browser.
const PREFERENCE_KEY = 'mezq.locale';
const listeners = new Set<() => void>();
/**
 * The choice made in this page load when storage refused to save it (blocked, full, private mode).
 * It wins over whatever storage still holds, so the language the user picked is the one shown.
 */
let unsaved: Locale | undefined;

export function readPreferredLocale(): Locale {
  if (unsaved) return unsaved;
  try {
    const stored = localStorage.getItem(PREFERENCE_KEY);
    return LOCALES.find((l) => l === stored) ?? DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

export function setPreferredLocale(locale: Locale): void {
  try {
    localStorage.setItem(PREFERENCE_KEY, locale);
    unsaved = undefined;
  } catch {
    unsaved = locale;
  }
  for (const listener of listeners) listener();
}

/**
 * The language the HTML being hydrated was rendered in, which hydration must reproduce: each
 * prerendered page carries its own in <html lang>, and the SPA fallback (which also paints the
 * 404 of a missing /en/… path) the default one. At build time, the path's.
 */
function renderedLocale(fromPath: Locale | undefined): Locale {
  if (typeof document === 'undefined') return fromPath ?? DEFAULT_LOCALE;
  return LOCALES.find((l) => l === document.documentElement.lang) ?? DEFAULT_LOCALE;
}

/** The URL language on public pages; the stored preference everywhere else. */
export function useLocale(): Locale {
  const fromPath = localeFromPath(useLocation().pathname);
  return useSyncExternalStore(
    subscribe,
    () => fromPath ?? readPreferredLocale(),
    () => renderedLocale(fromPath),
  );
}

/** A count's text in its two forms: Spanish and English need no others. */
export type Plural = { one: string; other: string };

/** The form of `forms` the language's plural rules choose for `count`, with {count} filled in. */
export function plural(locale: Locale, forms: Plural, count: number): string {
  const tag = locale === 'es' ? 'es-ES' : 'en-GB';
  return fill(new Intl.PluralRules(tag).select(count) === 'one' ? forms.one : forms.other, { count: new Intl.NumberFormat(tag).format(count) });
}

/** Replaces each {name} in a catalog text with its value. */
export function fill(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (match, key: string) => (key in values ? String(values[key]) : match));
}

export function useMessages(): Messages {
  return catalogs[useLocale()];
}
