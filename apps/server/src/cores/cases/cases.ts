import { randomUUID } from 'node:crypto';
import { hasVisibleText, reasonText } from '@mezq/contracts/auth';
import {
  CASE_CONTENT_SCHEMA_VERSION,
  CASE_WRITERS,
  caseContentV1,
  caseDocumentLinks,
  type CaseContentV1,
  type CaseDetail,
  type CaseMember,
  type CasePermissions,
  type CaseState,
  type CaseSummary,
  type CaseTransitionRequest,
  type LinkedDocumentView,
  type ReassignCaseRequest,
  type RevisionSummary,
  type RevisionView,
  type RuleRunView,
} from '@mezq/contracts/cases';
import { holdsAny, type Page, type Role } from '@mezq/contracts/orgs';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type pg from 'pg';
import type { Cases as CasesTable, DB as CasesDB, Revisions } from '../../kernel/db/types/cases.ts';
import { schemaDb } from '../../kernel/db.ts';
import type { CanonicalJson } from '../../kernel/hash.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { record, type AuditAction, type AuditActor } from '../audit/index.ts';
import { versionsForCase, type CaseVersion } from '../documents/index.ts';
import { userProfiles, type RequestContext } from '../identity/index.ts';
import { activeMemberRoles } from '../organizations/index.ts';
import { accountActive, editorRole, editsAs, isEditor, isWriter, rolesForWrite } from './access.ts';
import { actions } from './actions.ts';
import { caseAuthors, caseHeader, latestRuleRun, loadRevision, SUBMITTED_STATES, verifyRevisions, type StoredRevision, type StoredRuleRun } from './channels.ts';
import { changedFields, linkChanges, revisionHash, sortedLinks, type LinkKey, type RevisionLink } from './revision.ts';
import { runRules, type LinkedVersion } from './rules/rules.ts';

export interface CasesOptions {
  /** The mezq_app pool. */
  pool: pg.Pool;
}

/**
 * A member acting on a case. The role the audit trail records is not the caller's: the core sets the
 * one that authorized the command, read inside its transaction (CAS-D8).
 */
export type Actor = Omit<AuditActor, 'role'> & { userId: string };

/** Why a command changed nothing. A case of another organization is `not_found`, as a missing one. */
export type CaseRefusal =
  | 'not_found'
  /** Not a writing member (CASE_WRITERS), or not the case's creator or assigned reviewer (CAS-D1). */
  | 'forbidden'
  /** `expectedHeadRevisionId` is no longer the head: someone saved in between (CAS-D3). */
  | 'stale'
  /** Its state or its assignment is not what the user saw: someone acted in between (CAS-D3, CAS-D8). */
  | 'case_changed'
  | 'withdrawn'
  | 'evaluation_in_progress'
  | 'invalid_reason'
  /** A save after a submission needs a reason (CAS-D8). */
  | 'reason_required'
  | 'invalid_content'
  | 'invalid_documents'
  /** A linked version this organization does not hold. */
  | 'document_not_found'
  /** A linked version whose bytes have not arrived: nothing pins what it is yet. */
  | 'document_not_ready'
  | 'invalid_reviewer'
  | 'invalid_approver'
  /** The reviewer and the approver would be the same person (CAS-D8). */
  | 'same_person'
  | 'already_submitted'
  | 'not_submitted'
  /** It waits for its approver (CAS-D12): nothing but returning, approving or reassigning changes it. */
  | 'in_approval'
  /** Its QA review was approved (CAS-D12): only reopening it, with a reason, or reassigning changes it. */
  | 'review_approved'
  /** A reassignment in approval that leaves it without an approver (CAS-D12). */
  | 'approver_required';

type Trx = Transaction<CasesDB>;
type CaseRow = Selectable<CasesTable>;
type Values = { [key: string]: CanonicalJson };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_PAGE = 200;
/** «Mi trabajo» (CAS-D8, CAS-D12): while the reviewer or the approver has something to do or follow. Not review_approved: it is done. */
const OPEN_STATES: readonly CaseState[] = ['draft', ...SUBMITTED_STATES, 'in_approval'];
/** The approval states (CAS-D12), which only the reviews core reaches and leaves (beginApproval, endApproval) and which no command of this core edits, evaluates or withdraws. */
const APPROVAL_STATES: readonly CaseState[] = ['in_approval', 'review_approved'];
const inApproval = (row: CaseRow): row is CaseRow & { state: 'in_approval' | 'review_approved' } => APPROVAL_STATES.includes(row.state as CaseState);
const iso = (d: Date | null) => (d === null ? null : d.toISOString());
const linkKeys = (links: readonly LinkKey[]): CanonicalJson[] => links.map((l) => ({ role: l.role, evidence_kind: l.evidenceKind, version_id: l.versionId }));

/** A reason given to a command: blank, or with nothing to see, is none (null), anything else must be a valid reason (one line, 1 to 500 characters) or it is invalid. */
function parseReason(reason: string | null | undefined): { valid: true; reason: string | null } | { valid: false } {
  if (reason === null || reason === undefined || !hasVisibleText(reason)) return { valid: true, reason: null };
  const parsed = reasonText.safeParse(reason);
  return parsed.success ? { valid: true, reason: parsed.data } : { valid: false };
}

/** `created_at` in ms and the id: the lists' order (newest first) and cursor. */
const cursorOf = (row: { created_at: Date; id: string }) => `${row.created_at.getTime()}.${row.id}`;

export type Cases = ReturnType<typeof createCases>;

/*
 * Every command runs as mezq_app inside withTenant(organization, actor), locks the case row first
 * (saves, submissions, reopening, withdrawal and assignment of one case serialize) and records its
 * event last, on the organization's stream (AUD-D2). Other cores are reached through their channels:
 * documents' versions, organizations' member roles, identity's names and audit's record.
 */
export function createCases(options: CasesOptions) {
  const db: Kysely<CasesDB> = schemaDb<CasesDB>(options.pool, 'cases');

  const audit = (trx: Trx, organizationId: string, ctx: RequestContext, actor: AuditActor, action: AuditAction, caseId: string, values: { old?: Values; new?: Values }, reason: string | null = null) =>
    record(trx, {
      organizationId,
      actor,
      action,
      object: { type: 'case', id: caseId },
      oldValues: values.old ?? null,
      newValues: values.new ?? null,
      reason,
      ip: ctx.ip,
      requestId: ctx.requestId,
    });

  /** The case row, locked until the transaction ends; undefined outside the organization or missing. */
  const lockCase = (trx: Trx, organizationId: string, caseId: string) =>
    UUID.test(caseId)
      ? trx.selectFrom('cases').selectAll().where('organization_id', '=', organizationId).where('id', '=', caseId).forUpdate().executeTakeFirst()
      : Promise.resolve(undefined);

  /**
   * The role a reassignment is authorized by (CAS-D8): the case's own reviewer acts in their writing
   * role; anyone else only as an approver of the organization. Null when neither applies.
   */
  const reassignsAs = (row: CaseRow, userId: string, roles: readonly Role[]): Role | null => {
    const own = row.reviewer_user_id === userId ? editorRole(roles) : null;
    return own ?? (roles.includes('qa_approver') ? 'qa_approver' : null);
  };

  /** An approver is an active member with the qa_approver role. */
  const isApprover = async (trx: Trx, organizationId: string, userId: string) => ((await rolesForWrite(trx, organizationId, userId)) ?? []).includes('qa_approver');

  /** Whether the user created the case or saved any of its revisions: such a person never approves it (CAS-D8). */
  const isAuthor = async (trx: Trx, row: CaseRow, userId: string) => (await caseAuthors(trx, row.organization_id, row.id)).includes(userId);

  /** Whether a submission of the case ever passed (any revision): every later save needs a reason (CAS-D8). Read under the case's lock. */
  const everSubmitted = async (trx: Trx, row: CaseRow) =>
    (await trx.selectFrom('rule_runs').select('id').where('organization_id', '=', row.organization_id).where('case_id', '=', row.id).where('passed', '=', true).limit(1).executeTakeFirst()) !== undefined;

  /** The links of a save, each version checked with documents (this organization's, bytes arrived) and pinned by its SHA-256. */
  async function resolveLinks(trx: Trx, organizationId: string, input: unknown): Promise<RevisionLink[] | 'invalid_documents' | 'document_not_found' | 'document_not_ready'> {
    const parsed = caseDocumentLinks.safeParse(input ?? []);
    if (!parsed.success) return 'invalid_documents';
    const versions = await versionsForCase(trx, organizationId, parsed.data.map((l) => l.versionId));
    const links: RevisionLink[] = [];
    for (const link of parsed.data) {
      const version = versions.get(link.versionId);
      if (!version) return 'document_not_found';
      if (version.sha256 === null) return 'document_not_ready';
      links.push({ role: link.role, evidenceKind: link.evidenceKind, documentId: version.documentId, versionId: link.versionId, sha256: version.sha256 });
    }
    return sortedLinks(links);
  }

  async function insertRevision(
    trx: Trx,
    organizationId: string,
    caseId: string,
    // A reopening of an approved review copies the head's content as stored (Selectable<Revisions>['content']), so its hash stays the head's,
    // with the version of the schema it was written with (CAS-D2).
    revision: { id: string; number: number; parentId: string | null; schemaVersion: number; content: CaseContentV1 | Selectable<Revisions>['content']; links: RevisionLink[]; hash: string; reason: string | null; userId: string },
  ): Promise<void> {
    await trx
      .insertInto('revisions')
      .values({
        id: revision.id,
        organization_id: organizationId,
        case_id: caseId,
        number: revision.number,
        content: JSON.stringify(revision.content),
        content_schema_version: revision.schemaVersion,
        content_sha256: revision.hash,
        parent_revision_id: revision.parentId,
        change_reason: revision.reason,
        created_by: revision.userId,
      })
      .execute();
    if (revision.links.length === 0) return;
    await trx
      .insertInto('revision_documents')
      .values(
        revision.links.map((l) => ({
          revision_id: revision.id,
          organization_id: organizationId,
          role: l.role,
          evidence_kind: l.evidenceKind,
          document_id: l.documentId,
          document_version_id: l.versionId,
          version_sha256: l.sha256,
        })),
      )
      .execute();
  }

  /** What the rules see of each linked version now (CAS-D6): its state and the newest version of its document with text. */
  async function observe(trx: Trx, organizationId: string, links: readonly RevisionLink[]): Promise<LinkedVersion[]> {
    const versions = await versionsForCase(trx, organizationId, links.map((l) => l.versionId));
    return links.map((l) => {
      const version = versions.get(l.versionId);
      // documents never deletes a version (DOC-D1): a linked one that is gone is a broken database.
      if (!version) throw missingVersion(l.versionId);
      return { role: l.role, documentId: l.documentId, versionId: l.versionId, state: version.state, latestVersionId: version.latestVersionId };
    });
  }

  /**
   * The rules' "now" (CAS-D7): the database clock when the rules run, after the case's lock was
   * taken (clock_timestamp(), not the transaction's start), so runs of one case are ordered as they
   * happened. Truncated to milliseconds, which is what timestamptz(3) stores and `Date` holds, so
   * rules run again on the stored row give the same input hash.
   */
  const submissionInstant = async (trx: Trx) =>
    (await sql<{ at: Date }>`select date_trunc('milliseconds', clock_timestamp()) as at`.execute(trx)).rows[0]?.at as Date;

  // ----- Read helpers -----

  /**
   * What the user may do on the case now, as the commands would decide it (CAS-D8), for the web to
   * offer only that. Read without holding anything: a command checks again under its locks.
   */
  async function permissionsOf(trx: Trx, row: CaseRow, userId: string): Promise<CasePermissions> {
    const held = await activeMemberRoles(trx, row.organization_id, userId);
    const roles = held !== null && (await accountActive(trx, userId)) ? held : [];
    const editor = isEditor(row, userId) && editorRole(roles) !== null;
    const open = row.state !== 'withdrawn' && !inApproval(row) && row.evaluation_started_at === null;
    const edit = open && editor;
    return {
      edit,
      saveNeedsReason: edit && (await everSubmitted(trx, row)),
      submit: edit && row.state === 'draft',
      reopen: edit && SUBMITTED_STATES.includes(row.state as CaseState),
      reopenApproved: editor && row.state === 'review_approved',
      withdraw: edit,
      evaluate: edit && SUBMITTED_STATES.includes(row.state as CaseState),
      reassign: row.state !== 'withdrawn' && reassignsAs(row, userId, roles) !== null,
    };
  }

  /**
   * Names of the given users and the roles each still holds: an assignee who is no longer an active
   * member with the role of their assignment (a writing role for the reviewer, qa_approver for the
   * approver), or whose account is deactivated, shows «sin asignar» (CAS-D8). Nothing is locked.
   */
  async function membersOf(trx: Trx, organizationId: string, ids: readonly (string | null)[]) {
    const unique = [...new Set(ids.filter((id): id is string => id !== null))];
    const profiles = await userProfiles(trx, unique);
    const roles = new Map<string, Role[]>();
    for (const id of unique) {
      const held = await activeMemberRoles(trx, organizationId, id);
      if (held !== null && profiles.get(id)?.status !== 'deactivated') roles.set(id, held);
    }
    const shown = (id: string): CaseMember => ({ userId: id, displayName: profiles.get(id)?.displayName ?? null });
    return {
      person: shown,
      assignee: (id: string | null, as: 'reviewer' | 'approver'): CaseMember | null => {
        const held = id === null ? undefined : roles.get(id);
        if (id === null || held === undefined) return null;
        return (as === 'reviewer' ? holdsAny(held, CASE_WRITERS) : held.includes('qa_approver')) ? shown(id) : null;
      },
    };
  }
  type Members = Awaited<ReturnType<typeof membersOf>>;

  const summaryOf = (row: CaseRow, members: Members): CaseSummary => ({
    id: row.id,
    reference: row.reference,
    title: row.title,
    state: row.state as CaseState,
    evaluationInProgress: row.evaluation_started_at !== null,
    reviewer: members.assignee(row.reviewer_user_id, 'reviewer'),
    approver: members.assignee(row.approver_user_id, 'approver'),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  });

  const missingVersion = (versionId: string) => new Error(`linked version ${versionId} is missing`);

  const linkedView = (l: RevisionLink, version: CaseVersion | undefined): LinkedDocumentView => {
    // As observe: a linked version that is gone is a broken database, never shown as some state.
    if (!version) throw missingVersion(l.versionId);
    return { role: l.role, evidenceKind: l.evidenceKind, documentId: l.documentId, versionId: l.versionId, sha256: l.sha256, state: version.state, latestVersionId: version.latestVersionId };
  };

  async function revisionView(trx: Trx, organizationId: string, stored: StoredRevision, members: Members): Promise<RevisionView> {
    const versions = await versionsForCase(trx, organizationId, stored.links.map((l) => l.versionId));
    const { row } = stored;
    return {
      id: row.id,
      number: row.number,
      contentSchemaVersion: row.content_schema_version,
      content: stored.content,
      contentSha256: row.content_sha256,
      parentRevisionId: row.parent_revision_id,
      changeReason: row.change_reason,
      createdAt: row.created_at.toISOString(),
      createdBy: members.person(row.created_by),
      documents: stored.links.map((l) => linkedView(l, versions.get(l.versionId))),
    };
  }

  const runView = (run: Omit<StoredRuleRun, 'id'> & { id: string | null }): RuleRunView => ({
    id: run.id,
    revisionId: run.revisionId,
    rulesetVersion: run.rulesetVersion,
    rulesetSha256: run.rulesetSha256,
    inputSha256: run.inputSha256,
    submittedAt: run.submittedAt.toISOString(),
    passed: run.passed,
    results: run.results,
  });

  return {
    // ----- Commands -----

    /**
     * A new case (CAS-D3, CAS-D8) with its first revision: numbered per organization (DEV-0001), the
     * creator as its reviewer and, optionally, an approver who is another person holding qa_approver.
     */
    async create(
      actor: Actor,
      organizationId: string,
      input: { content: unknown; documents?: unknown; approverUserId?: string | null },
      ctx: RequestContext,
    ): Promise<{ caseId: string; reference: string; revisionId: string; contentSha256: string } | CaseRefusal> {
      const content = caseContentV1.safeParse(input.content);
      if (!content.success) return 'invalid_content';
      const approver = input.approverUserId ?? null;
      if (approver === actor.userId) return 'same_person';
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        const role = editorRole((await rolesForWrite(trx, organizationId, actor.userId)) ?? []);
        if (!role) return 'forbidden';
        if (approver !== null && !(await isApprover(trx, organizationId, approver))) return 'invalid_approver';
        const links = await resolveLinks(trx, organizationId, input.documents);
        if (typeof links === 'string') return links;
        // Numbers are given one after another per organization.
        await sql`select pg_advisory_xact_lock(hashtextextended(${`cases.number:${organizationId}`}, 0))`.execute(trx);
        const last = await trx.selectFrom('cases').select((eb) => eb.fn.max('number').as('n')).where('organization_id', '=', organizationId).executeTakeFirstOrThrow();
        const caseId = randomUUID();
        const revisionId = randomUUID();
        const hash = revisionHash(content.data, links);
        const created = await trx
          .insertInto('cases')
          .values({
            id: caseId,
            organization_id: organizationId,
            number: (last.n ?? 0) + 1,
            title: content.data.header.title,
            head_revision_id: revisionId,
            reviewer_user_id: actor.userId,
            approver_user_id: approver,
            created_by: actor.userId,
          })
          .returning('reference')
          .executeTakeFirstOrThrow();
        await insertRevision(trx, organizationId, caseId, { id: revisionId, number: 1, parentId: null, schemaVersion: CASE_CONTENT_SCHEMA_VERSION, content: content.data, links, hash, reason: null, userId: actor.userId });
        await audit(trx, organizationId, ctx, { ...actor, role }, actions.created, caseId, {
          new: { reference: created.reference, revision_id: revisionId, number: 1, content_sha256: hash, reviewer_user_id: actor.userId, approver_user_id: approver, documents: linkKeys(links) },
        });
        return { caseId, reference: created.reference, revisionId, contentSha256: hash };
      });
    },

    /**
     * Saves a new immutable revision (CAS-D3, CAS-D4) on top of `expectedHeadRevisionId`, or `stale`.
     * After a submission it needs a reason and returns the case to draft. The same content and links
     * as the head save nothing (`unchanged`). Audited with both hashes, the paths of the changed
     * fields and the links added and removed, never the content.
     */
    async saveRevision(
      actor: Actor,
      organizationId: string,
      caseId: string,
      input: { expectedHeadRevisionId: string; content: unknown; documents?: unknown; reason?: string | null },
      ctx: RequestContext,
    ): Promise<{ revisionId: string; number: number; contentSha256: string } | 'unchanged' | CaseRefusal> {
      const content = caseContentV1.safeParse(input.content);
      if (!content.success) return 'invalid_content';
      const given = parseReason(input.reason);
      if (!given.valid) return 'invalid_reason';
      const reason = given.reason;
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        const row = await lockCase(trx, organizationId, caseId);
        if (!row) return 'not_found';
        const role = await editsAs(trx, organizationId, row, actor.userId);
        if (!role) return 'forbidden';
        // Whoever edits on an older head learns that first, whatever happened since (CAS-D3).
        if (row.head_revision_id !== input.expectedHeadRevisionId) return 'stale';
        if (row.state === 'withdrawn') return 'withdrawn';
        if (inApproval(row)) return row.state;
        if (row.evaluation_started_at !== null) return 'evaluation_in_progress';
        if (reason === null && (await everSubmitted(trx, row))) return 'reason_required';
        const links = await resolveLinks(trx, organizationId, input.documents);
        if (typeof links === 'string') return links;
        const head = (await loadRevision(trx, organizationId, row.head_revision_id)) as StoredRevision;
        const hash = revisionHash(content.data, links);
        if (hash === head.row.content_sha256) return 'unchanged';
        const revisionId = randomUUID();
        const number = head.row.number + 1;
        await insertRevision(trx, organizationId, caseId, { id: revisionId, number, parentId: head.row.id, schemaVersion: CASE_CONTENT_SCHEMA_VERSION, content: content.data, links, hash, reason, userId: actor.userId });
        await trx
          .updateTable('cases')
          .set({ head_revision_id: revisionId, title: content.data.header.title, state: 'draft', submitted_revision_id: null, submitted_at: null, evaluation_id: null, updated_at: sql<Date>`now()` })
          .where('id', '=', caseId)
          .execute();
        const changes = linkChanges(head.links, links);
        await audit(
          trx,
          organizationId,
          ctx,
          { ...actor, role },
          actions.revisionSaved,
          caseId,
          {
            old: { revision_id: head.row.id, number: head.row.number, content_sha256: head.row.content_sha256, state: row.state },
            new: {
              revision_id: revisionId,
              number,
              content_sha256: hash,
              state: 'draft',
              changed_fields: changedFields(head.content, content.data),
              documents_added: linkKeys(changes.added),
              documents_removed: linkKeys(changes.removed),
            },
          },
          reason,
        );
        return { revisionId, number, contentSha256: hash };
      });
    },

    /**
     * Submits the head revision (CAS-D3, CAS-D6): the rules run on it, on what documents reports of
     * its linked versions and on the transaction's instant, and the run is stored. Without a blocking
     * failure the case is ready for evaluation (`submitted`); with one it stays a draft and the
     * refusal is audited (`blocked`, SC-10).
     */
    async submit(
      actor: Actor,
      organizationId: string,
      caseId: string,
      input: { expectedHeadRevisionId: string },
      ctx: RequestContext,
    ): Promise<{ outcome: 'submitted' | 'blocked'; ruleRun: RuleRunView } | CaseRefusal> {
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        const row = await lockCase(trx, organizationId, caseId);
        if (!row) return 'not_found';
        const role = await editsAs(trx, organizationId, row, actor.userId);
        if (!role) return 'forbidden';
        // A caller who saw an older head learns that first, whatever happened since.
        if (row.head_revision_id !== input.expectedHeadRevisionId) return 'stale';
        if (row.state === 'withdrawn') return 'withdrawn';
        if (row.state !== 'draft') return 'already_submitted';
        const head = (await loadRevision(trx, organizationId, row.head_revision_id)) as StoredRevision;
        const documents = await observe(trx, organizationId, head.links);
        const submittedAt = await submissionInstant(trx);
        const run = runRules({ content: head.content, documents, submittedAt });
        const ruleRunId = randomUUID();
        await trx
          .insertInto('rule_runs')
          .values({
            id: ruleRunId,
            organization_id: organizationId,
            case_id: caseId,
            revision_id: head.row.id,
            ruleset_version: run.rulesetVersion,
            ruleset_sha256: run.rulesetSha256,
            input_sha256: run.inputSha256,
            submitted_at: submittedAt,
            documents: JSON.stringify(documents),
            results: JSON.stringify(run.results),
            passed: run.passed,
            created_by: actor.userId,
          })
          .execute();
        if (run.passed) {
          await trx
            .updateTable('cases')
            .set({ state: 'ready_for_evaluation', submitted_revision_id: head.row.id, submitted_at: submittedAt, updated_at: sql<Date>`now()` })
            .where('id', '=', caseId)
            .execute();
        }
        const blocking = [...new Set(run.results.filter((r) => r.blocking && r.outcome === 'failed').map((r) => r.ruleId))];
        await audit(trx, organizationId, ctx, { ...actor, role }, run.passed ? actions.submitted : actions.submissionBlocked, caseId, {
          old: { state: row.state },
          new: {
            state: run.passed ? 'ready_for_evaluation' : row.state,
            revision_id: head.row.id,
            content_sha256: head.row.content_sha256,
            rule_run_id: ruleRunId,
            ruleset_version: run.rulesetVersion,
            ruleset_sha256: run.rulesetSha256,
            input_sha256: run.inputSha256,
            blocking_rules: blocking,
          },
        });
        const ruleRun = runView({ id: ruleRunId, revisionId: head.row.id, rulesetVersion: run.rulesetVersion, rulesetSha256: run.rulesetSha256, inputSha256: run.inputSha256, submittedAt, documents, results: run.results, passed: run.passed });
        return { outcome: run.passed ? 'submitted' : 'blocked', ruleRun };
      });
    },

    /**
     * Returns a submitted case to draft, with a reason (CAS-D3); its head revision stays as it is.
     * From review_approved (CAS-D12) it saves the head again as revision n + 1, content and links
     * unchanged (the same hash), with the reason: the approved revision n and all E5 signed for it
     * stay as they are, and the new cycle needs its own submission, evaluation and approval. Never
     * from in_approval: the approver returns it. As its effect depends on the state, it only runs on
     * the head (`stale`) and in the state (`case_changed`) the user saw.
     */
    async reopen(actor: Actor, organizationId: string, caseId: string, input: CaseTransitionRequest, ctx: RequestContext): Promise<'done' | CaseRefusal> {
      const given = parseReason(input.reason);
      if (!given.valid) return 'invalid_reason';
      if (given.reason === null) return 'reason_required';
      const reason = given.reason;
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        const row = await lockCase(trx, organizationId, caseId);
        if (!row) return 'not_found';
        const role = await editsAs(trx, organizationId, row, actor.userId);
        if (!role) return 'forbidden';
        if (row.head_revision_id !== input.expectedHeadRevisionId) return 'stale';
        if (row.state !== input.expectedState) return 'case_changed';
        if (row.state === 'withdrawn') return 'withdrawn';
        if (row.state === 'in_approval') return 'in_approval';
        if (row.state === 'review_approved') {
          const head = (await loadRevision(trx, organizationId, row.head_revision_id)) as StoredRevision;
          const revisionId = randomUUID();
          const number = head.row.number + 1;
          await insertRevision(trx, organizationId, caseId, {
            id: revisionId,
            number,
            parentId: head.row.id,
            schemaVersion: head.row.content_schema_version,
            content: head.row.content,
            links: head.links,
            hash: head.row.content_sha256,
            reason,
            userId: actor.userId,
          });
          await trx
            .updateTable('cases')
            .set({ head_revision_id: revisionId, state: 'draft', submitted_revision_id: null, submitted_at: null, evaluation_id: null, updated_at: sql<Date>`now()` })
            .where('id', '=', caseId)
            .execute();
          await audit(
            trx,
            organizationId,
            ctx,
            { ...actor, role },
            actions.reopened,
            caseId,
            { old: { state: row.state, revision_id: head.row.id }, new: { state: 'draft', revision_id: revisionId, number, content_sha256: head.row.content_sha256 } },
            reason,
          );
          return 'done';
        }
        if (!SUBMITTED_STATES.includes(row.state)) return 'not_submitted';
        if (row.evaluation_started_at !== null) return 'evaluation_in_progress';
        await trx.updateTable('cases').set({ state: 'draft', submitted_revision_id: null, submitted_at: null, updated_at: sql<Date>`now()` }).where('id', '=', caseId).execute();
        await audit(trx, organizationId, ctx, { ...actor, role }, actions.reopened, caseId, { old: { state: row.state, revision_id: row.head_revision_id }, new: { state: 'draft' } }, reason);
        return 'done';
      });
    },

    /** Withdraws a case for good, with a reason, on the head and in the state the user saw (as reopen): it is kept, read-only, and leaves the work lists. */
    async withdraw(actor: Actor, organizationId: string, caseId: string, input: CaseTransitionRequest, ctx: RequestContext): Promise<'done' | CaseRefusal> {
      const given = parseReason(input.reason);
      if (!given.valid || given.reason === null) return 'invalid_reason';
      const reason = given.reason;
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        const row = await lockCase(trx, organizationId, caseId);
        if (!row) return 'not_found';
        const role = await editsAs(trx, organizationId, row, actor.userId);
        if (!role) return 'forbidden';
        if (row.head_revision_id !== input.expectedHeadRevisionId) return 'stale';
        if (row.state !== input.expectedState) return 'case_changed';
        if (row.state === 'withdrawn') return 'withdrawn';
        if (inApproval(row)) return row.state;
        if (row.evaluation_started_at !== null) return 'evaluation_in_progress';
        await trx.updateTable('cases').set({ state: 'withdrawn', submitted_revision_id: null, submitted_at: null, updated_at: sql<Date>`now()` }).where('id', '=', caseId).execute();
        await audit(trx, organizationId, ctx, { ...actor, role }, actions.withdrawn, caseId, { old: { state: row.state }, new: { state: 'withdrawn' } }, reason);
        return 'done';
      });
    },

    /**
     * Assigns the reviewer and the approver (CAS-D8), with a reason: an approver (qa_approver) or the
     * case's own reviewer may. Only what `input` names changes, and only while it is still who the user
     * saw (`expected`, as the reads show them: null for «sin asignar», `case_changed` otherwise), so
     * nobody undoes another's assignment without knowing. The reviewer is an active member with a
     * writing role, the approver one with qa_approver (or nobody yet), and never the same person.
     */
    async reassign(
      actor: Actor,
      organizationId: string,
      caseId: string,
      input: ReassignCaseRequest,
      ctx: RequestContext,
    ): Promise<'done' | 'unchanged' | CaseRefusal> {
      const given = parseReason(input.reason);
      if (!given.valid || given.reason === null) return 'invalid_reason';
      const reason = given.reason;
      if (input.reviewer && !UUID.test(input.reviewer.userId)) return 'invalid_reviewer';
      if (input.approver && input.approver.userId !== null && !UUID.test(input.approver.userId)) return 'invalid_approver';
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        const row = await lockCase(trx, organizationId, caseId);
        if (!row) return 'not_found';
        const role = reassignsAs(row, actor.userId, (await rolesForWrite(trx, organizationId, actor.userId)) ?? []);
        if (!role) return 'forbidden';
        if (row.state === 'withdrawn') return 'withdrawn';
        const members = await membersOf(trx, organizationId, [row.reviewer_user_id, row.approver_user_id]);
        const seen = (id: string | null, as: 'reviewer' | 'approver') => members.assignee(id, as)?.userId ?? null;
        if (input.reviewer && input.reviewer.expected !== seen(row.reviewer_user_id, 'reviewer')) return 'case_changed';
        if (input.approver && input.approver.expected !== seen(row.approver_user_id, 'approver')) return 'case_changed';
        const reviewer = input.reviewer ? input.reviewer.userId : row.reviewer_user_id;
        const approver = input.approver ? input.approver.userId : row.approver_user_id;
        if (reviewer === approver) return 'same_person';
        // In approval the case waits for its approver (CAS-D12): another may take the place, nobody may leave it empty.
        if (row.state === 'in_approval' && approver === null) return 'approver_required';
        if (reviewer === row.reviewer_user_id && approver === row.approver_user_id) return 'unchanged';
        // Who created the case or saved any revision of it never approves it.
        if (approver !== null && approver !== row.approver_user_id && (await isAuthor(trx, row, approver))) return 'same_person';
        if (reviewer !== row.reviewer_user_id && !(await isWriter(trx, organizationId, reviewer))) return 'invalid_reviewer';
        if (approver !== null && approver !== row.approver_user_id && !(await isApprover(trx, organizationId, approver))) return 'invalid_approver';
        await trx
          .updateTable('cases')
          .set({ reviewer_user_id: reviewer, approver_user_id: approver, updated_at: sql<Date>`now()` })
          .where('id', '=', caseId)
          .execute();
        await audit(
          trx,
          organizationId,
          ctx,
          { ...actor, role },
          actions.assignmentChanged,
          caseId,
          {
            old: { reviewer_user_id: row.reviewer_user_id, approver_user_id: row.approver_user_id },
            new: { reviewer_user_id: reviewer, approver_user_id: approver },
          },
          reason,
        );
        return 'done';
      });
    },

    // ----- Reads -----

    /**
     * The organization's cases, newest first, with a total and a cursor over (created_at, id). By
     * state, or `mine`: «Mi trabajo», the user's cases as reviewer or approver in draft, ready for evaluation, evaluated
     * or in approval (CAS-D8, CAS-D12).
     */
    async listCases(organizationId: string, userId: string, filters: { state?: CaseState; mine?: boolean }, page: { cursor?: string; limit?: number } = {}): Promise<Page<CaseSummary> | 'invalid'> {
      const limit = page.limit ?? 50;
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) return 'invalid';
      const after = page.cursor === undefined ? undefined : /^(\d{1,15})\.([0-9a-f-]{36})$/.exec(page.cursor);
      if (page.cursor !== undefined && !(after && UUID.test(after[2] as string))) return 'invalid';
      return withTenant(db, organizationId, userId, async (trx) => {
        let matching = trx.selectFrom('cases').where('organization_id', '=', organizationId);
        if (filters.state) matching = matching.where('state', '=', filters.state);
        // The cases the user reviews or is to approve, while there is something to do or follow.
        if (filters.mine) matching = matching.where((w) => w.or([w('reviewer_user_id', '=', userId), w('approver_user_id', '=', userId)])).where('state', 'in', [...OPEN_STATES]);
        const { total } = await matching.select((eb) => eb.fn.countAll<string>().as('total')).executeTakeFirstOrThrow();
        let rows = matching.selectAll();
        if (after) {
          const at = new Date(Number(after[1]));
          rows = rows.where((w) => w.or([w('created_at', '<', at), w.and([w('created_at', '=', at), w('id', '<', after[2] as string)])]));
        }
        const found = await rows.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute();
        const shown = found.slice(0, limit);
        const members = await membersOf(trx, organizationId, shown.flatMap((r) => [r.reviewer_user_id, r.approver_user_id]));
        const last = shown.at(-1);
        return { items: shown.map((r) => summaryOf(r, members)), total: Number(total), nextCursor: found.length > limit && last ? cursorOf(last) : null };
      });
    },

    /**
     * Whether the organization has the case, from its row alone: for a read about the case that must
     * answer also when a revision of it no longer verifies (its audit trail, CAS-D10).
     */
    async caseExists(organizationId: string, userId: string, caseId: string): Promise<boolean> {
      return withTenant(db, organizationId, userId, async (trx) => (await caseHeader(trx, organizationId, caseId)) !== undefined);
    },

    /** One case with its head revision, its linked documents as they stand now and the latest run of its head; undefined when it is not this organization's. */
    async caseDetail(organizationId: string, userId: string, caseId: string): Promise<CaseDetail | undefined> {
      if (!UUID.test(caseId)) return undefined;
      return withTenant(db, organizationId, userId, async (trx) => {
        const row = await trx.selectFrom('cases').selectAll().where('organization_id', '=', organizationId).where('id', '=', caseId).executeTakeFirst();
        if (!row) return undefined;
        const head = (await loadRevision(trx, organizationId, row.head_revision_id)) as StoredRevision;
        const members = await membersOf(trx, organizationId, [row.reviewer_user_id, row.approver_user_id, row.created_by, head.row.created_by]);
        const lastRun = await latestRuleRun(trx, organizationId, head.row.id);
        return {
          ...summaryOf(row, members),
          createdBy: members.person(row.created_by),
          submittedAt: iso(row.submitted_at),
          head: await revisionView(trx, organizationId, head, members),
          lastRuleRun: lastRun && runView(lastRun),
          permissions: await permissionsOf(trx, row, userId),
        };
      });
    },

    /** One revision of a case whole, to read or compare an older one; undefined when the case has no such revision. */
    async readRevision(organizationId: string, userId: string, caseId: string, revisionId: string): Promise<RevisionView | undefined> {
      if (!UUID.test(revisionId)) return undefined;
      return withTenant(db, organizationId, userId, async (trx) => {
        const stored = await loadRevision(trx, organizationId, revisionId);
        if (!stored || stored.row.case_id !== caseId) return undefined;
        return revisionView(trx, organizationId, stored, await membersOf(trx, organizationId, [stored.row.created_by]));
      });
    },

    /** A case's revisions, newest first, each with what it changed from its parent (field paths and links), without content. */
    async listRevisions(organizationId: string, userId: string, caseId: string): Promise<RevisionSummary[] | undefined> {
      if (!UUID.test(caseId)) return undefined;
      return withTenant(db, organizationId, userId, async (trx) => {
        const rows = await trx.selectFrom('revisions').selectAll().where('organization_id', '=', organizationId).where('case_id', '=', caseId).orderBy('number').execute();
        if (rows.length === 0) return undefined;
        const linkRows = await trx
          .selectFrom('revision_documents')
          .selectAll()
          .where('organization_id', '=', organizationId)
          .where('revision_id', 'in', rows.map((r) => r.id))
          .execute();
        // Every revision is verified against its hash before anything about it is shown.
        const revisions = verifyRevisions(rows, linkRows);
        const members = await membersOf(trx, organizationId, rows.map((r) => r.created_by));
        return revisions
          .map(({ row: r, links }, i): RevisionSummary => {
            const parent = i === 0 ? undefined : revisions[i - 1];
            const changes = linkChanges(parent?.links ?? [], links);
            const shown = (l: RevisionLink) => ({ role: l.role, evidenceKind: l.evidenceKind, documentId: l.documentId, versionId: l.versionId });
            return {
              id: r.id,
              number: r.number,
              contentSha256: r.content_sha256,
              changeReason: r.change_reason,
              createdAt: r.created_at.toISOString(),
              createdBy: members.person(r.created_by),
              changedFields: parent ? changedFields(parent.row.content, r.content) : [],
              documentsAdded: changes.added.map(shown),
              documentsRemoved: changes.removed.map(shown),
            };
          })
          .reverse();
      });
    },

    /**
     * The readiness panel (CAS-D6): the rules on the head revision now, as a submission would run
     * them, without storing anything or changing the case. Its id is null.
     */
    async readiness(organizationId: string, userId: string, caseId: string): Promise<RuleRunView | undefined> {
      if (!UUID.test(caseId)) return undefined;
      return withTenant(db, organizationId, userId, async (trx) => {
        const row = await trx.selectFrom('cases').select('head_revision_id').where('organization_id', '=', organizationId).where('id', '=', caseId).executeTakeFirst();
        if (!row) return undefined;
        const head = (await loadRevision(trx, organizationId, row.head_revision_id)) as StoredRevision;
        const documents = await observe(trx, organizationId, head.links);
        const submittedAt = await submissionInstant(trx);
        const run = runRules({ content: head.content, documents, submittedAt });
        return runView({ id: null, revisionId: head.row.id, rulesetVersion: run.rulesetVersion, rulesetSha256: run.rulesetSha256, inputSha256: run.inputSha256, submittedAt, documents, results: run.results, passed: run.passed });
      });
    },
  };
}
