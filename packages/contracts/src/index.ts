/** Body of `GET /api/health` (liveness). */
export type HealthResponse = { status: 'ok' };

/** Body of `GET /api/health/ready`: 503 with `unavailable` while the database does not answer. */
export type ReadinessResponse = { status: 'ok' | 'unavailable' };

export * from './locale.ts';
// The auth schemas carry zod, so they live behind their own entry (`@mezq/contracts/auth`) and stay
// out of the public pages' bundle.
