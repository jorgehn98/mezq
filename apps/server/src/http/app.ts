import { Hono } from 'hono';
import { compress } from 'hono/compress';
import type pg from 'pg';
import { healthRoutes } from './health.ts';
import { securityHeaders } from './security.ts';
import { webRoutes, type WebBuild } from './static.ts';

export interface AppOptions {
  /** The built web app to serve next to /api. Without it the server answers only /api. */
  web?: WebBuild;
  /** The `mezq_app` pool. Without it readiness reports the database as unavailable. */
  pool?: pg.Pool;
}

export function createApp({ web, pool }: AppOptions = {}): Hono {
  const app = new Hono();
  app.use(securityHeaders);
  app.use(compress());

  app.route('/api/health', healthRoutes(pool));
  // Unknown API paths stay API 404s, never the web app's HTML.
  app.all('/api/*', (c) => c.notFound());

  if (web) app.route('/', webRoutes(web));
  return app;
}
