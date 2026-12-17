import { useEffect, type ReactNode } from 'react';
import { isRouteErrorResponse, Links, Meta, Outlet, Scripts, ScrollRestoration } from 'react-router';
import { PageSkeleton } from '~/components/page-skeleton';
import { StatusPage } from '~/components/status-page';
import { useLocale, useMessages } from '~/i18n';
import { THEME_SCRIPT } from '~/lib/theme';
import plexSansMedium from './styles/fonts/IBMPlexSans-Medium.woff2?url';
import plexSansRegular from './styles/fonts/IBMPlexSans-Regular.woff2?url';
import appCss from './styles/app.css?url';
import type { Route } from './+types/root';

export const links: Route.LinksFunction = () => [
  { rel: 'icon', href: '/brand/mezq-mark.svg', type: 'image/svg+xml' },
  { rel: 'preload', href: plexSansRegular, as: 'font', type: 'font/woff2', crossOrigin: 'anonymous' },
  { rel: 'preload', href: plexSansMedium, as: 'font', type: 'font/woff2', crossOrigin: 'anonymous' },
  { rel: 'stylesheet', href: appCss },
];

export function Layout({ children }: { children: ReactNode }) {
  const locale = useLocale();
  // Hydration keeps the prerendered lang (the SPA fallback and the 404 page are rendered in the
  // default language), so the attribute follows the active language here, for every route.
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  return (
    // The theme script sets the class before hydration.
    <html lang={locale} suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="light dark" />
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
        <Meta />
        <Links />
      </head>
      <body>
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}

/** Painted into the SPA fallback (index.html) while the app under /app loads. */
export function HydrateFallback() {
  return <PageSkeleton />;
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  const m = useMessages();
  const notFound = isRouteErrorResponse(error) && error.status === 404;
  if (!notFound) console.error(error);
  return notFound ? (
    <StatusPage code="404" title={m.errors.notFoundTitle} text={m.errors.notFoundText} />
  ) : (
    <StatusPage code={m.errors.errorCode} title={m.errors.errorTitle} text={m.errors.errorText} retry />
  );
}
