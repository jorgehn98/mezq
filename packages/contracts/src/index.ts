/** Body of `GET /api/health` (liveness). */
export type HealthResponse = { status: 'ok' };

/** Body of `GET /api/health/ready`: 503 with `unavailable` while the database does not answer. */
export type ReadinessResponse = { status: 'ok' | 'unavailable' };

export * from './locale.ts';
