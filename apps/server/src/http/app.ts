import type { HealthResponse } from '@mezq/contracts';
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { securityHeaders } from './security.ts';
import { webRoutes, type WebBuild } from './static.ts';

export interface AppOptions {
  /** The built web app to serve next to /api. Without it the server answers only /api. */
  web?: WebBuild;
}

export function createApp({ web }: AppOptions = {}): Hono {
  const app = new Hono();
  app.use(securityHeaders);
  app.use(compress());

  app.get('/api/health', (c) => c.json<HealthResponse>({ status: 'ok' }));
  // Unknown API paths stay API 404s, never the web app's HTML.
  app.all('/api/*', (c) => c.notFound());
  // Unknown API paths stay API 404s, never the web app's HTML.

  if (web) app.route('/', webRoutes(web));
  return app;
}
