import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { HTTPException } from 'hono/http-exception';
import type pg from 'pg';
import type { Identity } from '../cores/identity/index.ts';
import { authRoutes } from './auth.ts';
import { identityOpsRoutes } from './auth-ops.ts';
import { csrfGuard } from './csrf.ts';
import { healthRoutes } from './health.ts';
import { securityHeaders } from './security.ts';
import { requireSession } from './session.ts';
import { webRoutes, type WebBuild } from './static.ts';

/** Origins of `pnpm dev` (Vite) and `pnpm start`, when MEZQ_PUBLIC_ORIGIN is not set outside production. */
export const DEV_ORIGINS = ['http://localhost:5173', 'http://localhost:3000'];

export interface AppOptions {
  /** The built web app to serve next to /api. Without it the server answers only /api. */
  web?: WebBuild;
  /** The `mezq_app` pool. Without it readiness reports the database as unavailable. */
  pool?: pg.Pool;
  /** The identity core. Without it no route behind a session exists. */
  identity?: Identity;
  /** The origins Mezq is served on; state-changing API requests must come from one of them. */
  origins?: readonly string[];
  /** Header holding the client IP set by the proxy in front (Railway: X-Real-IP); unset, the socket address. */
  clientIpHeader?: string;
}

export function createApp({ web, pool, identity, origins = DEV_ORIGINS, clientIpHeader }: AppOptions = {}): Hono {
  const app = new Hono();
  app.use(securityHeaders);
  app.use(compress());
  // Driver and library messages can quote values (emails, content): log the error code only.
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    console.error(`request error code=${'code' in error ? String(error.code) : error.name}`);
    const unavailable = 'code' in error && error.code === 'auth_unavailable';
    return c.json({ error: unavailable ? 'auth_unavailable' : 'internal' }, unavailable ? 503 : 500);
  });

  app.use('/api/*', csrfGuard(origins));
  app.route('/api/health', healthRoutes(pool));
  if (identity) {
    app.route('/api/auth', authRoutes(identity, clientIpHeader));
    app.route('/api/ops/identity', identityOpsRoutes(identity, clientIpHeader));
    // Every other API route needs an active session (decision 0013); routes added below inherit it.
    app.use('/api/*', requireSession(identity, clientIpHeader));
  }
  // Unknown API paths stay API 404s, never the web app's HTML.
  app.all('/api/*', (c) => c.notFound());

  if (web) app.route('/', webRoutes(web));
  return app;
}