import { reasonRequest } from '@mezq/contracts/auth';
import {
  buildReleaseRequest,
  changeDatesRequest,
  corpusFileName,
  corpusPageQuery,
  createSourceRequest,
  createVersionRequest,
  MAX_CORPUS_FILE_BYTES,
  type CorpusAlert,
  type CorpusErrorCode,
  type CorpusReleases,
  type CorpusSources,
  type ReadyVersion,
  type RegressionRunView,
  type ReleaseDetail,
} from '@mezq/contracts/corpus';
import { budgetChangeRequest, microUsdOf, type AiBudgetView } from '@mezq/contracts/ai';
import type { CommandResponse } from '@mezq/contracts/orgs';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { PlatformBudget } from '../cores/ai/index.ts';
import type { Actor, Corpus } from '../cores/corpus/index.ts';
import { operatorMayAct, type Identity } from '../cores/identity/index.ts';
import { readBody } from './auth.ts';
import { requireOperator } from './auth-ops.ts';
import { readQuery } from './ops.ts';
import type { SessionEnv } from './session.ts';

/**
 * The PUT that carries a corpus version's PDF (CRP-D3): like the library's upload, a binary body that
 * csrfGuard requires to be application/octet-stream, outside the console's small body limit; the
 * core counts every byte instead.
 */
export const CORPUS_UPLOAD_PATH = /^\/api\/ops\/corpus\/versions\/[0-9a-f-]{36}\/file$/;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fail = (c: Context, error: CorpusErrorCode, status: ContentfulStatusCode) => c.json<{ error: CorpusErrorCode }>({ error }, status);

/** Status of each refusal of the core's commands. */
const STATUS: Record<string, ContentfulStatusCode> = {
  forbidden: 403,
  not_found: 404,
  code_taken: 409,
  version_exists: 409,
  conflict: 409,
  not_retryable: 409,
  not_ready: 409,
  duplicate_state: 409,
  not_draft: 409,
  regression_missing: 409,
  regression_failed: 409,
  embeddings_missing: 409,
  states_outdated: 409,
  texts_changed: 409,
  mixed_pipeline: 409,
  uploads_busy: 429,
  unsupported_format: 415,
  file_too_large: 413,
  upload_interrupted: 400,
  upload_too_slow: 400,
  storage_unavailable: 503,
  regression_unavailable: 503,
};
const refuse = (c: Context, outcome: string) => fail(c, outcome as CorpusErrorCode, STATUS[outcome] ?? 400);
const answer = (c: Context, outcome: string) => (outcome === 'done' || outcome === 'unchanged' ? c.json<CommandResponse>({ status: outcome }) : refuse(c, outcome));

/**
 * /api/ops/corpus: the operator's console of the regulatory corpus (CRP-D1, ORG-D8). Only an active
 * session of a platform operator gets through. Every command runs in the platform's scope and is
 * audited on the platform stream with role `operator`; reads use the same scope.
 */
export function corpusRoutes(identity: Identity, corpus: Corpus, budget?: PlatformBudget): Hono<SessionEnv> {
  const ops = new Hono<SessionEnv>();
  ops.use(requireOperator(identity));
  // JSON bodies are small; the PDF's PUT counts its own bytes (CRP-D3).
  const small = bodyLimit({ maxSize: 16 * 1024, onError: (c) => fail(c, 'invalid_request', 413) });
  const actorOf = (c: Context<SessionEnv>): Actor => {
    const { user } = c.get('session');
    return { userId: user.id, name: user.displayName, email: user.email, role: 'operator' };
  };
  const idOf = (c: Context) => {
    const id = c.req.param('id') ?? '';
    return UUID.test(id) ? id : undefined;
  };

  ops.get('/sources', async (c) => {
    const query = readQuery(c, corpusPageQuery);
    const page = query && (await corpus.listSources(actorOf(c).userId, query));
    return page && page !== 'invalid' ? c.json<CorpusSources>(page) : fail(c, 'invalid_request', 400);
  });

  ops.get('/releases', async (c) => {
    const query = readQuery(c, corpusPageQuery);
    const page = query && (await corpus.listReleases(actorOf(c).userId, query));
    return page && page !== 'invalid' ? c.json<CorpusReleases>(page) : fail(c, 'invalid_request', 400);
  });

  ops.get('/ready-versions', async (c) => c.json<{ items: ReadyVersion[] }>({ items: await corpus.readyVersions(actorOf(c).userId) }));

  ops.get('/alerts', async (c) => c.json<{ items: CorpusAlert[] }>({ items: await corpus.alerts(actorOf(c).userId) }));

  ops.post('/sources', small, async (c) => {
    const body = await readBody(c, createSourceRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    const created = await corpus.createSource(actorOf(c), body, c.get('ctx'));
    return typeof created === 'object' ? c.json<{ id: string }>(created, 201) : refuse(c, created);
  });

  ops.post('/sources/:id/versions', small, async (c) => {
    const body = await readBody(c, createVersionRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    const id = idOf(c);
    if (!id) return fail(c, 'not_found', 404);
    const created = await corpus.createVersion(actorOf(c), id, body, c.get('ctx'));
    return typeof created === 'object' ? c.json<{ id: string }>(created, 201) : refuse(c, created);
  });

  ops.put('/versions/:id/file', async (c) => {
    const id = idOf(c);
    if (!id) return fail(c, 'not_found', 404);
    const name = corpusFileName.safeParse(c.req.query('fileName'));
    if (!name.success) return fail(c, 'invalid_request', 400);
    // A declared length past the limit is refused before reading anything; the core counts the rest.
    const length = Number(c.req.header('content-length') ?? NaN);
    if (Number.isFinite(length) && length > MAX_CORPUS_FILE_BYTES) return fail(c, 'file_too_large', 413);
    return answer(c, await corpus.receiveFile(actorOf(c), id, name.data, c.req.raw.body, c.get('ctx')));
  });

  ops.post('/versions/:id/retry', small, async (c) => {
    const id = idOf(c);
    if (!id) return fail(c, 'not_found', 404);
    return answer(c, await corpus.retryVersion(actorOf(c), id, c.get('ctx')));
  });

  ops.post('/versions/:id/dates', small, async (c) => {
    const body = await readBody(c, changeDatesRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    const id = idOf(c);
    if (!id) return fail(c, 'not_found', 404);
    const { reason, ...dates } = body;
    return answer(c, await corpus.changeDates(actorOf(c), id, dates, reason, c.get('ctx')));
  });

  ops.post('/releases', small, async (c) => {
    const body = await readBody(c, buildReleaseRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    const built = await corpus.buildRelease(actorOf(c), body, c.get('ctx'));
    return typeof built === 'object' ? c.json<{ id: string }>(built, 201) : refuse(c, built);
  });

  ops.get('/releases/:id', async (c) => {
    const id = idOf(c);
    const detail = id && (await corpus.releaseDetail(actorOf(c).userId, id));
    return detail ? c.json<ReleaseDetail>(detail) : fail(c, 'not_found', 404);
  });

  ops.post('/releases/:id/regression', small, async (c) => {
    const id = idOf(c);
    if (!id) return fail(c, 'not_found', 404);
    const run = await corpus.runRegression(actorOf(c), id, c.get('ctx'));
    return typeof run === 'object' ? c.json<RegressionRunView>(run) : refuse(c, run);
  });

  ops.post('/releases/:id/activate', small, async (c) => {
    const body = await readBody(c, reasonRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    const id = idOf(c);
    if (!id) return fail(c, 'not_found', 404);
    return answer(c, await corpus.activateRelease(actorOf(c), id, body.reason, c.get('ctx')));
  });

  // The platform's AI budget, which the corpus' indexing and regression spend (AI-D4, CRP-D3).
  if (budget) {
    ops.get('/ai-budget', async (c) => c.json<AiBudgetView>(await budget.overview()));

    ops.post('/ai-budget', small, async (c) => {
      const body = await readBody(c, budgetChangeRequest);
      if (!body) return fail(c, 'invalid_request', 400);
      const actor = actorOf(c);
      const change = { monthlyLimitMicroUsd: microUsdOf(body.monthlyLimitUsd), actor, reason: body.reason, requestId: c.get('ctx').requestId, ip: c.get('ctx').ip };
      return answer(c, await budget.change(change, async (trx) => ((await operatorMayAct(trx, actor.userId)) ? 'ok' : 'forbidden')));
    });
  }

  return ops;
}