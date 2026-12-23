import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { HTTPException } from 'hono/http-exception';
import type { AuthErrorResponse } from '@mezq/contracts/auth';
import type pg from 'pg';
import { platformBudget, type OrganizationPseudonymTerms } from '../cores/ai/index.ts';
import type { Cases } from '../cores/cases/index.ts';
import type { Corpus } from '../cores/corpus/index.ts';
import type { Documents } from '../cores/documents/index.ts';
import type { Evaluations } from '../cores/evaluations/index.ts';
import type { Exports } from '../cores/exports/index.ts';
import type { Identity } from '../cores/identity/index.ts';
import type { Organizations } from '../cores/organizations/index.ts';
import type { Reviews } from '../cores/reviews/index.ts';
import { authRoutes } from './auth.ts';
import { identityOpsRoutes } from './auth-ops.ts';
import { CORPUS_UPLOAD_PATH, corpusRoutes } from './corpus-ops.ts';
import { invitationRoutes } from './invitations.ts';
import { DOCUMENT_UPLOAD_PATH } from './documents.ts';
import { operatorRoutes, type OperatorBudgets } from './ops.ts';
import { orgRoutes } from './org.ts';
import { errorCode } from '../kernel/error-code.ts';
import { csrfGuard } from './csrf.ts';
import { healthRoutes } from './health.ts';
import { securityHeaders } from './security.ts';
import { requestScope, requireSession, type SessionEnv } from './session.ts';
import { webRoutes, type WebBuild } from './static.ts';

/** Origins of `pnpm dev` (Vite) and `pnpm start`, when MEZQ_PUBLIC_ORIGIN is not set outside production. */
export const DEV_ORIGINS = ['http://localhost:5173', 'http://localhost:3000'];

export interface AppOptions {
  /** The built web app to serve next to /api. Without it the server answers only /api. */
  web?: WebBuild;
  /** The `mezq_app` pool. Without it readiness reports the database as unavailable. */
  pool?: pg.Pool;
  /** The `mezq_operator` pool: readiness waits for it too. */
  operatorPool?: pg.Pool;
  /** The identity core. Without it no route behind a session exists. */
  identity?: Identity;
  /** The organizations core; its routes need identity too. */
  organizations?: Organizations;
  /** The origins Mezq is served on; state-changing API requests must come from one of them. */
  origins?: readonly string[];
  /** Header holding the client IP set by the proxy in front (Railway: X-Real-IP); unset, the socket address. */
  clientIpHeader?: string;
  /** The documents core; its routes live under the organization routes. */
  documents?: Documents;
  /** The AI budget of each organization, for the operator console and the organization's administration. */
  ai?: OperatorBudgets;
  /** The regulatory corpus; its console lives under /api/ops/corpus. */
  corpus?: Corpus;
  /** The deviation cases; their routes live under the organization routes. */
  cases?: Cases;
  /** The cases' evaluations; their routes live under a case's. */
  evaluations?: Evaluations;
  /** The organizations' terms to pseudonymize, for their administration. */
  terms?: OrganizationPseudonymTerms;
  /** The cases' QA reviews and signatures; their routes live under a case's. */
  reviews?: Reviews;
  /** The PDF reports of approved QA reviews; their routes live under a case's. */
  reports?: Exports;
}

export function createApp({ web, pool, operatorPool, identity, organizations, origins = DEV_ORIGINS, clientIpHeader, documents, ai, corpus, cases, evaluations, terms, reviews, reports }: AppOptions = {}): Hono<SessionEnv> {
  const app = new Hono<SessionEnv>();
  app.use(securityHeaders);
  app.use(compress());
  // Driver and library messages can quote values (emails, content): log the error code only.
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    const code = errorCode(error);
    if (code === 'state_conflict') return c.json<AuthErrorResponse>({ error: 'conflict' }, 409);
    console.error(`request error code=${code} request=${c.get('ctx')?.requestId ?? '-'}`);
    const unavailable = code === 'auth_unavailable';
    return c.json<AuthErrorResponse>({ error: unavailable ? 'auth_unavailable' : 'internal' }, unavailable ? 503 : 500);
  });

  app.use('/api/*', requestScope(clientIpHeader));
  app.use('/api/*', csrfGuard(origins, [DOCUMENT_UPLOAD_PATH, CORPUS_UPLOAD_PATH]));
  app.route('/api/health', healthRoutes(pool, operatorPool));
  if (identity) {
    app.route('/api/auth', authRoutes(identity));
    app.route('/api/ops/identity', identityOpsRoutes(identity, organizations));
    // Reachable without a session: accepting an invitation may create the account.
    if (organizations) app.route('/api/invitations', invitationRoutes(identity, organizations));
    // Every other API route needs an active session (decision 0013); routes added below inherit it.
    app.use('/api/*', requireSession(identity));
    if (corpus) app.route('/api/ops/corpus', corpusRoutes(identity, corpus, pool && platformBudget(pool)));
    if (organizations) {
      app.route('/api/ops/organizations', operatorRoutes(identity, organizations, ai));
      app.route('/api/orgs', orgRoutes(identity, organizations, { documents, budgets: ai?.budgets, cases, evaluations, terms, reviews, reports }));
    }
  }
  // Unknown API paths stay API 404s, never the web app's HTML.
  app.all('/api/*', (c) => c.notFound());

  if (web) app.route('/', webRoutes(web));
  return app;
}