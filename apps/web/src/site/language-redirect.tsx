import { DEFAULT_LOCALE } from '@mezq/contracts';
import { redirect } from 'react-router';
import { browserLocale } from '~/i18n';

// In production the server redirects `/` before this loads (see apps/server/src/http/static.ts).
export function clientLoader() {
  return redirect(`/${browserLocale() ?? DEFAULT_LOCALE}`);
}

export default function LanguageRedirect() {
  return null;
}
