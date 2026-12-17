import { DEFAULT_LOCALE, LOCALES } from '@mezq/contracts';
import { redirect } from 'react-router';

// In production the server redirects `/` before this loads (see apps/server/src/http/static.ts).
export function clientLoader() {
  const locale = navigator.languages
    .map((tag) => tag.slice(0, 2).toLowerCase())
    .find((tag) => LOCALES.some((l) => l === tag));
  return redirect(`/${locale ?? DEFAULT_LOCALE}`);
}

export default function LanguageRedirect() {
  return null;
}
