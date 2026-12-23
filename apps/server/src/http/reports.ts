import { CASE_READERS, CASE_WRITERS } from '@mezq/contracts/cases';
import type { ReportErrorCode, ReportView } from '@mezq/contracts/exports';
import { holdsAny, type CommandResponse, type Role } from '@mezq/contracts/orgs';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Exports } from '../cores/exports/index.ts';
import { codedErrors, getOnly } from './downloads.ts';
import type { OrgEnv } from './org.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type ApiError = ReportErrorCode | 'not_found' | 'forbidden' | 'not_available' | 'not_retryable' | 'invalid_request';
const fail = (c: Context, error: ApiError, status: ContentfulStatusCode) => c.json<{ error: ApiError }>({ error }, status);

/** Status of each refusal of the exports core's commands (EXP-D5, EXP-D6). */
const STATUS: Record<'not_found' | 'forbidden' | 'not_available' | 'not_retryable' | 'integrity_mismatch' | 'object_missing', ContentfulStatusCode> = {
  not_found: 404,
  forbidden: 403,
  not_available: 409,
  not_retryable: 409,
  // The stored bytes do not give the row's hash: audited by the core, never served.
  integrity_mismatch: 500,
  // There is no stored copy: audited by the core as its own case.
  object_missing: 500,
};

/** A file name for Content-Disposition (the core's is ASCII already: `DEV-0001-r3-revision-qa-es.pdf`), and the exact one in RFC 5987 form. */
function disposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '').replace(/["\\;]/g, '_').trim() || 'report.pdf';
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * /api/orgs/:slug/cases/:caseId/reports (stage E5, «Interfaz»; EXP-D5, EXP-D6): the PDF reports of
 * the case's approved QA reviews, ES and EN, current and historical. Its readers (CASE_READERS,
 * CAS-D8, the auditor included) list and download them; review and approval ask for «Retry», and the
 * core narrows it to the case's editors and assigned approver. Administration sees none of it. A
 * download is audited by the core before its first byte and streamed verified against its hash; it
 * leaves as an attachment that no cache keeps.
 */
export function reportRoutes(reports: Exports): Hono<OrgEnv> {
  const routes = new Hono<OrgEnv>();
  const allow =
    (roles: readonly Role[]): MiddlewareHandler<OrgEnv> =>
    async (c, next) => {
      if (!holdsAny(c.get('membership').roles, roles)) return fail(c, 'forbidden', 403);
      await next();
    };
  const scope = (c: Context<OrgEnv>) => ({ orgId: c.get('membership').organization.id, userId: c.get('session').user.id });
  const actorOf = (c: Context<OrgEnv>) => {
    const { user } = c.get('session');
    return { userId: user.id, name: user.displayName, email: user.email };
  };
  const ids = (c: Context, ...names: string[]) => {
    const values = names.map((n) => c.req.param(n) ?? '');
    return values.every((v) => UUID.test(v)) ? values : undefined;
  };

  routes.get('/reports', allow(CASE_READERS), async (c) => {
    const [caseId] = ids(c, 'caseId') ?? [];
    const { orgId, userId } = scope(c);
    const items = caseId && (await reports.listReports(orgId, userId, caseId));
    if (!items) return fail(c, 'not_found', 404);
    return c.json<{ items: ReportView[] }>({ items });
  });

  routes.post('/reports/:reportId/retries', allow(CASE_WRITERS), async (c) => {
    const [caseId, reportId] = ids(c, 'caseId', 'reportId') ?? [];
    if (!caseId || !reportId) return fail(c, 'not_found', 404);
    const { orgId, userId } = scope(c);
    // The report must be one of the case in the path.
    if (!(await reports.listReports(orgId, userId, caseId))?.some((r) => r.id === reportId)) return fail(c, 'not_found', 404);
    const outcome = await reports.retry(orgId, reportId, actorOf(c), c.get('ctx'));
    if (outcome !== 'done') return fail(c, outcome, STATUS[outcome]);
    return c.json<CommandResponse>({ status: 'done' });
  });

  routes.get('/reports/:reportId/file', getOnly, allow(CASE_READERS), async (c) => {
    const [caseId, reportId] = ids(c, 'caseId', 'reportId') ?? [];
    if (!caseId || !reportId) return fail(c, 'not_found', 404);
    const { orgId, userId } = scope(c);
    if (!(await reports.listReports(orgId, userId, caseId))?.some((r) => r.id === reportId)) return fail(c, 'not_found', 404);
    const opened = await reports.openReport(orgId, reportId, actorOf(c), c.get('ctx'));
    if (typeof opened === 'string') return fail(c, opened, STATUS[opened]);
    return c.body(codedErrors(opened.body), 200, {
      'Content-Type': 'application/pdf',
      'Content-Length': String(opened.size),
      'Content-Disposition': disposition(opened.fileName),
      'Cache-Control': 'no-store',
    });
  });

  return routes;
}
