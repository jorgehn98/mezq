import type { CaseAssignee, CaseDetail, CaseState, CaseSummary, RevisionSummary, RevisionView, RuleRunView } from '@mezq/contracts/cases';
import type { AuditEventView, OrganizationView, Page } from '@mezq/contracts/orgs';
import { useOutletContext } from 'react-router';
import { api, query } from '../../api.ts';

// The reads of /api/orgs/:slug/cases (CAS-D9). Their query keys start with
// [account, 'org', slug, 'cases'], so a change to any case refreshes every view of them.

export const casesBase = (slug: string) => `/api/orgs/${slug}/cases`;
export const caseBase = (slug: string, caseId: string) => `${casesBase(slug)}/${encodeURIComponent(caseId)}`;

export const listCases = (slug: string, params: { state?: CaseState; mine?: '1'; cursor?: string; limit?: number }) => api<Page<CaseSummary>>(`${casesBase(slug)}${query(params)}`);
export const readCase = (slug: string, caseId: string) => api<CaseDetail>(caseBase(slug, caseId));
export const readReadiness = (slug: string, caseId: string) => api<RuleRunView>(`${caseBase(slug, caseId)}/readiness`);
export const listRevisions = (slug: string, caseId: string) => api<{ items: RevisionSummary[] }>(`${caseBase(slug, caseId)}/revisions`);
export const readRevision = (slug: string, caseId: string, revisionId: string) => api<RevisionView>(`${caseBase(slug, caseId)}/revisions/${encodeURIComponent(revisionId)}`);
export const listAssignees = (slug: string) => api<{ items: CaseAssignee[] }>(`${casesBase(slug)}/assignees`);
export const caseAudit = (slug: string, caseId: string, cursor: string | undefined) => api<Page<AuditEventView>>(`${caseBase(slug, caseId)}/audit${query({ cursor, limit: 50 })}`);

/**
 * What a case's pages share (`/app/o/:slug/cases/:caseId/…`): the organization, the case, a way to
 * read it again (undefined when that read failed: the page keeps what it had) and a way to retire the
 * page's notice once the user edits; and «Reassign», when the user may (the review's segregation refusals lead to it).
 */
export type CaseContext = { org: OrganizationView; detail: CaseDetail; refresh: () => Promise<CaseDetail | undefined>; clearNotice: () => void; reassign: (() => void) | undefined };
export const useCaseContext = () => useOutletContext<CaseContext>();