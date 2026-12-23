import { DOCUMENT_READERS, DOCUMENT_WRITERS, documentKindRequest, documentsQuery, MAX_UPLOAD_BYTES, uploadIntentRequest, type DocumentDetail, type DocumentErrorCode, type DocumentSummary, type UploadIntentResponse } from '@mezq/contracts/documents';
import { holdsAny, ROLES, type CommandResponse, type Page } from '@mezq/contracts/orgs';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Actor, Documents } from '../cores/documents/index.ts';
import { readBody } from './auth.ts';
import { codedErrors, getOnly } from './downloads.ts';
import { readQuery } from './ops.ts';
import type { OrgEnv } from './org.ts';

/**
 * The PUT that carries an upload's bytes (decision 0014): the only API path whose body is binary.
 * csrfGuard requires application/octet-stream on it, and the organization routes' small body limit
 * does not apply to it; the core counts every byte instead (DOC-D2).
 */
export const DOCUMENT_UPLOAD_PATH = /^\/api\/orgs\/[a-z0-9-]+\/documents\/uploads\/[0-9a-f-]{36}$/;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fail = (c: Context, error: DocumentErrorCode, status: ContentfulStatusCode) => c.json<{ error: DocumentErrorCode }>({ error }, status);

/** Status of each refusal of the core's commands. */
const STATUS: Record<string, ContentfulStatusCode> = {
  forbidden: 403,
  not_found: 404,
  not_available: 409,
  not_retryable: 409,
  conflict: 409,
  upload_expired: 410,
  file_too_large: 413,
  unsupported_format: 415,
  size_mismatch: 400,
  upload_interrupted: 400,
  upload_too_slow: 400,
  uploads_busy: 429,
  storage_unavailable: 503,
  integrity_mismatch: 500,
  object_missing: 500,
};

/** A file name for Content-Disposition: ASCII for old clients, and the exact name in RFC 5987 form. */
function disposition(name: string): string {
  const ascii = name.normalize('NFKD').replace(/[^\x20-\x7e]/g, '').replace(/["\\;]/g, '_').trim() || 'document';
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * /api/orgs/:slug/documents (DOC-D6, DOC-D7): the organization's library, mounted under the
 * organization routes, which already resolved the membership (decision 0013). Review, approval and
 * the read-only audit read; review and approval upload and retry; administration sees none of it. A document or version of another organization answers
 * the same 404 as one that does not exist.
 */
export function documentRoutes(documents: Documents): Hono<OrgEnv> {
  const routes = new Hono<OrgEnv>();
  const allow =
    (roles: typeof DOCUMENT_READERS): MiddlewareHandler<OrgEnv> =>
    async (c, next) => {
      if (!holdsAny(c.get('membership').roles, roles)) return fail(c, 'forbidden', 403);
      await next();
    };
  const scope = (c: Context<OrgEnv>) => ({ orgId: c.get('membership').organization.id, userId: c.get('session').user.id });
  // The audit trail records the role the member acts in: the first of theirs that allows the act.
  const actorOf = (c: Context<OrgEnv>, roles: typeof DOCUMENT_READERS = DOCUMENT_WRITERS): Actor => {
    const { user } = c.get('session');
    const role = ROLES.find((r) => roles.includes(r) && c.get('membership').roles.includes(r)) ?? 'user';
    return { userId: user.id, name: user.displayName, email: user.email, role };
  };
  const ids = (c: Context, ...names: string[]) => {
    const values = names.map((n) => c.req.param(n) ?? '');
    return values.every((v) => UUID.test(v)) ? values : undefined;
  };

  routes.get('/', allow(DOCUMENT_READERS), async (c) => {
    const query = readQuery(c, documentsQuery);
    if (!query) return fail(c, 'invalid_request', 400);
    const { orgId, userId } = scope(c);
    const page = await documents.listDocuments(orgId, userId, { q: query.q }, { cursor: query.cursor, limit: query.limit });
    if (page === 'invalid') return fail(c, 'invalid_request', 400);
    return c.json<Page<DocumentSummary>>(page);
  });

  routes.post('/uploads', allow(DOCUMENT_WRITERS), async (c) => {
    const body = await readBody(c, uploadIntentRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    const created = await documents.createUpload(actorOf(c), scope(c).orgId, body, c.get('ctx'));
    if (typeof created === 'string') return fail(c, created, STATUS[created] ?? 400);
    const slug = c.get('membership').organization.slug;
    return c.json<UploadIntentResponse>(
      { documentId: created.documentId, versionId: created.versionId, uploadUrl: `/api/orgs/${slug}/documents/uploads/${created.versionId}`, expiresAt: created.expiresAt.toISOString() },
      201,
    );
  });

  routes.put('/uploads/:versionId', allow(DOCUMENT_WRITERS), async (c) => {
    const [versionId] = ids(c, 'versionId') ?? [];
    if (!versionId) return fail(c, 'not_found', 404);
    // A declared length past the limit is refused before reading anything; the core counts the rest.
    const length = Number(c.req.header('content-length') ?? NaN);
    if (Number.isFinite(length) && length > MAX_UPLOAD_BYTES) return fail(c, 'file_too_large', 413);
    const outcome = await documents.receiveUpload(actorOf(c), scope(c).orgId, versionId, c.req.raw.body, c.get('ctx'));
    if (outcome !== 'done') return fail(c, outcome, STATUS[outcome] ?? 400);
    return c.json<CommandResponse>({ status: 'done' });
  });

  // The uploader cancels before closing the connection, so the version says it was cancelled, not cut.
  routes.post('/uploads/:versionId/cancel', allow(DOCUMENT_WRITERS), async (c) => {
    const [versionId] = ids(c, 'versionId') ?? [];
    if (!versionId) return fail(c, 'not_found', 404);
    const outcome = await documents.cancelUpload(actorOf(c), scope(c).orgId, versionId, c.get('ctx'));
    if (outcome !== 'done') return fail(c, outcome, STATUS[outcome] ?? 400);
    return c.json<CommandResponse>({ status: 'done' });
  });

  routes.get('/:documentId', allow(DOCUMENT_READERS), async (c) => {
    const [documentId] = ids(c, 'documentId') ?? [];
    const { orgId, userId } = scope(c);
    const detail = documentId && (await documents.documentDetail(orgId, userId, documentId));
    if (!detail) return fail(c, 'not_found', 404);
    return c.json<DocumentDetail>(detail);
  });

  // An SOP of the organization or another document (DOC-D10), audited; the same kind again changes nothing.
  routes.post('/:documentId/kind', allow(DOCUMENT_WRITERS), async (c) => {
    const body = await readBody(c, documentKindRequest);
    const [documentId] = ids(c, 'documentId') ?? [];
    if (!body) return fail(c, 'invalid_request', 400);
    if (!documentId) return fail(c, 'not_found', 404);
    const outcome = await documents.setKind(actorOf(c), scope(c).orgId, documentId, body.kind, c.get('ctx'));
    if (outcome === 'not_found' || outcome === 'forbidden') return fail(c, outcome, STATUS[outcome] ?? 400);
    return c.json<CommandResponse>({ status: outcome });
  });

  routes.get('/:documentId/versions/:versionId/download', getOnly, allow(DOCUMENT_READERS), async (c) => {
    const [documentId, versionId] = ids(c, 'documentId', 'versionId') ?? [];
    if (!documentId || !versionId) return fail(c, 'not_found', 404);
    const opened = await documents.openVersion(scope(c).orgId, { actor: actorOf(c, DOCUMENT_READERS), ctx: c.get('ctx') }, documentId, versionId);
    if (typeof opened === 'string') return fail(c, opened, STATUS[opened] ?? 400);
    return c.body(codedErrors(opened.body), 200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(opened.size),
      'Content-Disposition': disposition(opened.fileName),
    });
  });

  routes.post('/:documentId/versions/:versionId/retry', allow(DOCUMENT_WRITERS), async (c) => {
    const [documentId, versionId] = ids(c, 'documentId', 'versionId') ?? [];
    if (!documentId || !versionId) return fail(c, 'not_found', 404);
    const outcome = await documents.retryVersion(actorOf(c), scope(c).orgId, documentId, versionId, c.get('ctx'));
    if (outcome !== 'done') return fail(c, outcome, STATUS[outcome] ?? 400);
    return c.json<CommandResponse>({ status: 'done' });
  });

  return routes;
}