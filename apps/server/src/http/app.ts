import type { HealthResponse } from '@mezq/contracts';
import { Hono } from 'hono';

export function createApp(): Hono {
  const app = new Hono();
  app.get('/api/health', (c) => c.json<HealthResponse>({ status: 'ok' }));
  return app;
}
