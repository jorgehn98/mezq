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
/** Used only when storage is blocked, so the choice still applies until reload. */
let unsaved: Locale | undefined;

function readPreference(): Locale {
  try {
    const stored = localStorage.getItem(PREFERENCE_KEY);
    return LOCALES.find((l) => l === stored) ?? DEFAULT_LOCALE;
  } catch {
    return unsaved ?? DEFAULT_LOCALE;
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
  unsaved = locale;
  try {
    localStorage.setItem(PREFERENCE_KEY, locale);
  } catch {
    // Storage blocked: `unsaved` keeps the choice for this page load.
  }
  for (const listener of listeners) listener();
}

/** The URL language on public pages; the stored preference everywhere else. */
export function useLocale(): Locale {
  const fromPath = localeFromPath(useLocation().pathname);
  const preferred = useSyncExternalStore(subscribe, readPreference, () => DEFAULT_LOCALE);
  return fromPath ?? preferred;
}

export function useMessages(): Messages {
  return catalogs[useLocale()];
}
