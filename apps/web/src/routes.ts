import { index, route, type RouteConfig } from '@react-router/dev/routes';

export default [
  // The server answers `/` with a redirect by Accept-Language; this route covers `pnpm dev`.
  index('site/language-redirect.tsx'),
  route('es', 'site/landing.tsx', { id: 'landing-es' }),
  route('en', 'site/landing.tsx', { id: 'landing-en' }),
  route('app', 'app/layout.tsx', [index('app/my-work.tsx')]),
] satisfies RouteConfig;
