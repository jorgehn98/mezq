import { randomUUID } from 'node:crypto';
import type { Transaction } from 'kysely';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import type { DB as CasesDB } from '../../kernel/db/types/cases.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { urls } from '../../kernel/testing/db.ts';
import { holdHead, streamEvents } from '../audit/testing.ts';
import { addVersion, deleteVersion, setVersionState } from '../documents/testing.ts';
import { addAccount, setAccountStatus } from '../identity/testing.ts';
import { addMember, addOrganization, deactivateMember, holdMembershipEnd, holdOrganization, tryDeactivateMember } from '../organizations/testing.ts';
import {
  beginApproval,
  beginEvaluation,
  caseAuthors,
  caseHeader,
  CaseIntegrityError,
  createCases,
  endApproval,
  endEvaluation,
  reviewAccess,
  revisionSnapshot,
  ruleRun,
  type Actor,
  type ApprovalOutcome,
  type EvaluationOutcome,
} from './index.ts';
import { SYNTHETIC_CASES } from './rules/fixtures.ts';
import { assignment, holdCase, transition } from './testing.ts';
import { runRules } from './rules/rules.ts';

// The cases core on Postgres as mezq_app (CAS-D1..D8): commands, revisions that never change,
// submission with its stored rule run, assignment, isolation between organizations and the
// channels E4 uses. Each test makes its own organization.

const appPool = new pg.Pool({ connectionString: urls.app, max: 8 });
const ownerPool = new pg.Pool({ connectionString: urls.admin, max: 2 });
const app = schemaDb<CasesDB>(appPool, 'cases');
const cases = createCases({ pool: appPool });
afterAll(() => Promise.all([appPool.end(), ownerPool.end()]));

const ctx = { ip: '127.0.0.1', requestId: null };
const TITLE = 'Etiqueta con el lote ilegible';
const draft = (title: string | null = TITLE) => ({ header: { title, language: 'es' } });
const complete = SYNTHETIC_CASES.find((c) => c.id === 'es-minor-complete')?.input.content;

/**
 * An organization with a reviewer, an approver, another reviewer, a member who reviews and approves
 * (`both`), an administrator and an auditor, each with an active account.
 */
async function world() {
  const org = await addOrganization();
  const ids = { reviewer: randomUUID(), approver: randomUUID(), other: randomUUID(), both: randomUUID(), admin: randomUUID(), auditor: randomUUID() };
  const roles: Record<keyof typeof ids, string[]> = {
    reviewer: ['qa_reviewer'],
    approver: ['qa_approver'],
    other: ['qa_reviewer'],
    both: ['qa_approver', 'qa_reviewer'],
    admin: ['org_admin'],
    auditor: ['auditor'],
  };
  for (const [name, id] of Object.entries(ids) as [keyof typeof ids, string][]) {
    await addAccount(id);
    await addMember(org, id, roles[name]);
  }
  const as = (userId: string): Actor => ({ userId, name: 'Test', email: 'test@example.test' });
  return { org, ids, as, reviewer: as(ids.reviewer) };
}

/** A case created by the world's reviewer; fails the test on a refusal. */
async function newCase(w: Awaited<ReturnType<typeof world>>, input: { content?: unknown; documents?: unknown } = {}) {
  const created = await cases.create(w.reviewer, w.org, { content: input.content ?? draft(), documents: input.documents }, ctx);
  if (typeof created === 'string') throw new Error(created);
  return created;
}

/** Rewrites a revision's content as the tables' owner with its immutability trigger off for that transaction only, as a hand edit of the database would. */
async function tamper(revisionId: string, contentExpression: string): Promise<void> {
  const client = await ownerPool.connect();
  try {
    await client.query('begin');
    await client.query('alter table cases.revisions disable trigger revisions_immutable');
    await client.query(`update cases.revisions set content = ${contentExpression} where id = $1`, [revisionId]);
    await client.query('alter table cases.revisions enable trigger revisions_immutable');
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

const ownerQuery = <R extends pg.QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) => ownerPool.query<R>(text, values);

/**
 * Waits, a bounded time (5 s), until `n` transactions wait behind the holding backend `pid`, directly
 * or behind another one that waits for it: only the test's own transactions are counted.
 */
async function blockedBy(pid: number, n: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const { rows } = await ownerQuery<{ n: number }>(
      `with recursive waiting(pid) as (
         select a.pid from pg_stat_activity a where $1 = any(pg_blocking_pids(a.pid))
         union
         select a.pid from pg_stat_activity a join waiting w on w.pid = any(pg_blocking_pids(a.pid))
       ) select count(*)::int as n from waiting`,
      [pid],
    );
    if ((rows[0]?.n ?? 0) >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`fewer than ${n} transactions ever waited behind ${pid}`);
}

describe('creating a case', () => {
  it('numbers cases per organization and stores revision 1, whose hash covers its links; the event holds no content', async () => {
    const w = await world();
    const report = await addVersion(w.org, { state: 'indexed' });
    const first = await newCase(w, { documents: [{ role: 'deviation_report', versionId: report.versionId }] });
    const second = await newCase(w);
    expect([first.reference, second.reference]).toEqual(['DEV-0001', 'DEV-0002']);
    const detail = await cases.caseDetail(w.org, w.ids.reviewer, first.caseId);
    expect(detail).toMatchObject({ reference: 'DEV-0001', title: TITLE, state: 'draft', reviewer: { userId: w.ids.reviewer }, approver: null });
    expect(detail?.head).toMatchObject({ id: first.revisionId, number: 1, parentRevisionId: null, contentSha256: first.contentSha256 });
    expect(detail?.head.documents).toEqual([
      { role: 'deviation_report', evidenceKind: null, documentId: report.documentId, versionId: report.versionId, sha256: report.sha256, state: 'indexed', latestVersionId: report.versionId },
    ]);
    // The same content without the link is another revision.
    expect(second.contentSha256).not.toBe(first.contentSha256);
    const created = (await streamEvents(w.org)).filter((e) => e.action === 'cases.case.created');
    expect(created[0]?.new_values).toEqual({
      reference: 'DEV-0001',
      revision_id: first.revisionId,
      number: 1,
      content_sha256: first.contentSha256,
      reviewer_user_id: w.ids.reviewer,
      approver_user_id: null,
      documents: [{ role: 'deviation_report', evidence_kind: null, version_id: report.versionId }],
    });
    expect(JSON.stringify(created)).not.toContain(TITLE);
  });

  it('is for writing members only: administration and the auditor are refused', async () => {
    const w = await world();
    expect(await cases.create(w.as(w.ids.admin), w.org, { content: draft() }, ctx)).toBe('forbidden');
    expect(await cases.create(w.as(w.ids.auditor), w.org, { content: draft() }, ctx)).toBe('forbidden');
    expect(await cases.create(w.as(randomUUID()), w.org, { content: draft() }, ctx)).toBe('forbidden');
  });

  it("refuses invalid content, another organization's version and a version whose bytes have not arrived", async () => {
    const w = await world();
    const theirs = await addVersion(randomUUID(), { state: 'indexed' });
    const uploading = await addVersion(w.org, { state: 'uploading' });
    expect(await cases.create(w.reviewer, w.org, { content: { header: { title: TITLE } } }, ctx)).toBe('invalid_content');
    expect(await cases.create(w.reviewer, w.org, { content: draft(), documents: [{ role: 'evidence', versionId: theirs.versionId }] }, ctx)).toBe('invalid_documents');
    expect(await cases.create(w.reviewer, w.org, { content: draft(), documents: [{ role: 'sop', versionId: theirs.versionId }] }, ctx)).toBe('document_not_found');
    expect(await cases.create(w.reviewer, w.org, { content: draft(), documents: [{ role: 'sop', versionId: uploading.versionId }] }, ctx)).toBe('document_not_ready');
  });

  it('takes an approver who holds qa_approver and is not the creator', async () => {
    const w = await world();
    expect(await cases.create(w.reviewer, w.org, { content: draft(), approverUserId: w.ids.reviewer }, ctx)).toBe('same_person');
    expect(await cases.create(w.reviewer, w.org, { content: draft(), approverUserId: w.ids.other }, ctx)).toBe('invalid_approver');
    const created = await cases.create(w.reviewer, w.org, { content: draft(), approverUserId: w.ids.approver }, ctx);
    if (typeof created === 'string') throw new Error(created);
    expect((await cases.caseDetail(w.org, w.ids.reviewer, created.caseId))?.approver).toEqual({ userId: w.ids.approver, displayName: 'Test' });
  });
});

describe('saving a revision', () => {
  it('adds a numbered revision on the expected head, refuses a stale one and saves nothing when nothing changed', async () => {
    const w = await world();
    const c = await newCase(w);
    const evidence = await addVersion(w.org, { state: 'indexed' });
    const saved = await cases.saveRevision(
      w.reviewer,
      w.org,
      c.caseId,
      { expectedHeadRevisionId: c.revisionId, content: draft('Etiqueta ilegible'), documents: [{ role: 'evidence', versionId: evidence.versionId, evidenceKind: 'batch_record' }] },
      ctx,
    );
    if (typeof saved === 'string') throw new Error(saved);
    expect(saved.number).toBe(2);
    expect(await cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft('Otra') }, ctx)).toBe('stale');
    expect(
      await cases.saveRevision(
        w.reviewer,
        w.org,
        c.caseId,
        { expectedHeadRevisionId: saved.revisionId, content: draft('Etiqueta ilegible'), documents: [{ role: 'evidence', versionId: evidence.versionId, evidenceKind: 'batch_record' }] },
        ctx,
      ),
    ).toBe('unchanged');
    const detail = await cases.caseDetail(w.org, w.ids.reviewer, c.caseId);
    expect(detail).toMatchObject({ title: 'Etiqueta ilegible', head: { id: saved.revisionId, number: 2, parentRevisionId: c.revisionId } });
    const event = (await streamEvents(w.org)).find((e) => e.action === 'cases.case.revision.saved');
    expect(event?.old_values).toEqual({ revision_id: c.revisionId, number: 1, content_sha256: c.contentSha256, state: 'draft' });
    expect(event?.new_values).toEqual({
      revision_id: saved.revisionId,
      number: 2,
      content_sha256: saved.contentSha256,
      state: 'draft',
      changed_fields: ['header.title'],
      documents_added: [{ role: 'evidence', evidence_kind: 'batch_record', version_id: evidence.versionId }],
      documents_removed: [],
    });
    expect(JSON.stringify(event)).not.toContain('Etiqueta');
  });

  it('lets only one of two saves on the same head through; the other is stale', { timeout: 20_000 }, async () => {
    const w = await world();
    const c = await newCase(w);
    // The audit head is taken last: holding it keeps the first save open after it wrote its revision,
    // while the second one has already started.
    const head = await holdHead(w.org);
    const pending = ['A', 'B'].map((t) => cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft(`Versión ${t}`) }, ctx));
    try {
      await blockedBy(head.pid, 2);
    } finally {
      await head.end();
    }
    const outcomes = await Promise.all(pending);
    expect(outcomes.filter((o) => o === 'stale')).toHaveLength(1);
    expect(outcomes.filter((o) => typeof o === 'object')).toHaveLength(1);
    const { rows } = await ownerQuery<{ number: number }>('select number from cases.revisions where case_id = $1 order by number', [c.caseId]);
    expect(rows.map((r) => r.number)).toEqual([1, 2]);
  });

  it('is for the creator and the assigned reviewer: another reviewer is refused until assigned', async () => {
    const w = await world();
    const c = await newCase(w);
    const other = w.as(w.ids.other);
    expect(await cases.saveRevision(other, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft('Otro') }, ctx)).toBe('forbidden');
    expect(await cases.reassign(w.reviewer, w.org, c.caseId, await assignment(cases, w.org, c.caseId, w.ids.other, null, 'Vacaciones'), ctx)).toBe('done');
    expect(typeof (await cases.saveRevision(other, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft('Otro') }, ctx))).toBe('object');
  });
});

describe('revisions are history', () => {
  it("never change, lose a link or gain one later, not even by the tables' owner", async () => {
    const w = await world();
    const report = await addVersion(w.org, { state: 'indexed' });
    const extra = await addVersion(w.org, { state: 'indexed' });
    const c = await newCase(w, { documents: [{ role: 'deviation_report', versionId: report.versionId }] });
    await expect(ownerQuery("update cases.revisions set content = '{}' where id = $1", [c.revisionId])).rejects.toThrow(/append-only/);
    await expect(ownerQuery('delete from cases.revisions where id = $1', [c.revisionId])).rejects.toThrow(/append-only/);
    await expect(ownerQuery('delete from cases.revision_documents where revision_id = $1', [c.revisionId])).rejects.toThrow(/append-only/);
    await expect(ownerQuery('truncate cases.revision_documents')).rejects.toThrow(/append-only/);
    await expect(
      ownerQuery(
        "insert into cases.revision_documents (revision_id, organization_id, role, document_id, document_version_id, version_sha256) values ($1, $2, 'sop', $3, $4, $5)",
        [c.revisionId, w.org, extra.documentId, extra.versionId, extra.sha256],
      ),
    ).rejects.toThrow(/only when it is created/);
    // mezq_app cannot even try: it holds no update or delete on them.
    await expect(withTenant(app, w.org, w.ids.reviewer, (trx) => trx.updateTable('revisions').set({ change_reason: 'x' }).where('id', '=', c.revisionId).execute())).rejects.toThrow(
      /permission denied/,
    );
  });

  it('a revision whose stored content no longer gives its hash is never served', async () => {
    const w = await world();
    const c = await newCase(w);
    await tamper(c.revisionId, `jsonb_set(content, '{header,title}', '"Cambiado"')`);
    await expect(withTenant(app, w.org, w.ids.reviewer, (trx) => revisionSnapshot(trx, w.org, c.revisionId))).rejects.toThrow(CaseIntegrityError);
    await expect(cases.caseDetail(w.org, w.ids.reviewer, c.caseId)).rejects.toThrow(CaseIntegrityError);
    await expect(cases.listRevisions(w.org, w.ids.reviewer, c.caseId)).rejects.toThrow(CaseIntegrityError);
  });

  it('a change the schema would undo (a leading space) is still a change: the hash is checked on the stored row', async () => {
    const w = await world();
    const c = await newCase(w);
    await tamper(c.revisionId, `jsonb_set(content, '{header,title}', to_jsonb(' ' || (content #>> '{header,title}')))`);
    await expect(cases.caseDetail(w.org, w.ids.reviewer, c.caseId)).rejects.toThrow(CaseIntegrityError);
    await expect(cases.readRevision(w.org, w.ids.reviewer, c.caseId, c.revisionId)).rejects.toThrow(CaseIntegrityError);
    await expect(cases.listRevisions(w.org, w.ids.reviewer, c.caseId)).rejects.toThrow(CaseIntegrityError);
  });
});

describe('submitting', () => {
  it('a blocking failure keeps the case a draft, stores the run and audits submission_blocked (SC-10)', async () => {
    const w = await world();
    const c = await newCase(w);
    const outcome = await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx);
    if (typeof outcome === 'string') throw new Error(outcome);
    expect(outcome.outcome).toBe('blocked');
    expect(outcome.ruleRun.passed).toBe(false);
    const detail = await cases.caseDetail(w.org, w.ids.reviewer, c.caseId);
    expect(detail).toMatchObject({ state: 'draft', submittedAt: null, lastRuleRun: { id: outcome.ruleRun.id, passed: false } });
    const event = (await streamEvents(w.org)).find((e) => e.action === 'cases.case.submission_blocked');
    expect(event?.new_values).toMatchObject({ state: 'draft', rule_run_id: outcome.ruleRun.id, blocking_rules: ['required_fields', 'deviation_report'] });
  });

  it('a complete case becomes ready for evaluation, and its stored run replays to the same input and results', async () => {
    const w = await world();
    const report = await addVersion(w.org, { state: 'indexed' });
    const c = await newCase(w, { content: complete, documents: [{ role: 'deviation_report', versionId: report.versionId }] });
    expect(await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: randomUUID() }, ctx)).toBe('stale');
    const outcome = await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx);
    if (typeof outcome === 'string') throw new Error(outcome);
    expect(outcome.outcome).toBe('submitted');
    expect(await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx)).toBe('already_submitted');
    // A newer version of the report arrives afterwards: the stored run keeps what the rules saw.
    await addVersion(w.org, { state: 'indexed', documentId: report.documentId });
    const snapshot = await withTenant(app, w.org, w.ids.reviewer, (trx) => revisionSnapshot(trx, w.org, c.revisionId));
    const run = snapshot?.ruleRun;
    expect(run?.documents).toEqual([{ role: 'deviation_report', documentId: report.documentId, versionId: report.versionId, state: 'indexed', latestVersionId: report.versionId }]);
    const replay = runRules({ content: snapshot!.content, documents: run!.documents, submittedAt: run!.submittedAt });
    expect(replay.inputSha256).toBe(run?.inputSha256);
    expect(replay.results).toEqual(run?.results);
    expect(run?.submittedAt.toISOString()).toBe(outcome.ruleRun.submittedAt);
    const detail = await cases.caseDetail(w.org, w.ids.reviewer, c.caseId);
    expect(detail).toMatchObject({ state: 'ready_for_evaluation', submittedAt: outcome.ruleRun.submittedAt });
    expect((await streamEvents(w.org)).some((e) => e.action === 'cases.case.submitted')).toBe(true);
  });

  it('a linked version still being read blocks; once indexed the same revision passes', async () => {
    const w = await world();
    const report = await addVersion(w.org, { state: 'indexing' });
    const c = await newCase(w, { content: complete, documents: [{ role: 'deviation_report', versionId: report.versionId }] });
    const blocked = await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx);
    expect(typeof blocked === 'object' && blocked.ruleRun.results.filter((r) => r.outcome === 'failed').map((r) => r.ruleId)).toEqual(['documents_ready']);
    await setVersionState(report.versionId, 'indexed');
    const passed = await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx);
    expect(typeof passed === 'object' && passed.outcome).toBe('submitted');
  });
});

describe('after a submission', () => {
  async function submitted() {
    const w = await world();
    const report = await addVersion(w.org, { state: 'indexed' });
    const c = await newCase(w, { content: complete, documents: [{ role: 'deviation_report', versionId: report.versionId }] });
    const outcome = await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx);
    if (typeof outcome === 'string' || outcome.outcome !== 'submitted') throw new Error('not submitted');
    return { w, c, documents: [{ role: 'deviation_report', versionId: report.versionId }] };
  }

  it('a save needs a reason, keeps it with the revision and returns the case to draft', async () => {
    const { w, c, documents } = await submitted();
    const changed = { ...complete, header: { ...complete!.header, title: 'Título corregido' } };
    const input = { expectedHeadRevisionId: c.revisionId, content: changed, documents };
    expect(await cases.saveRevision(w.reviewer, w.org, c.caseId, input, ctx)).toBe('reason_required');
    const saved = await cases.saveRevision(w.reviewer, w.org, c.caseId, { ...input, reason: 'Título corregido tras el envío' }, ctx);
    if (typeof saved === 'string') throw new Error(saved);
    const detail = await cases.caseDetail(w.org, w.ids.reviewer, c.caseId);
    expect(detail).toMatchObject({ state: 'draft', submittedAt: null, head: { number: 2, changeReason: 'Título corregido tras el envío' } });
    const event = (await streamEvents(w.org)).find((e) => e.action === 'cases.case.revision.saved');
    expect(event).toMatchObject({ reason: 'Título corregido tras el envío', old_values: { state: 'ready_for_evaluation' }, new_values: { state: 'draft' } });
  });

  it('reopening needs a reason; withdrawing needs one and ends the case', async () => {
    const { w, c } = await submitted();
    expect(await cases.reopen(w.reviewer, w.org, c.caseId, await transition(cases, w.org, c.caseId, '  '), ctx)).toBe('reason_required');
    expect(await cases.reopen(w.reviewer, w.org, c.caseId, await transition(cases, w.org, c.caseId, 'Falta un lote'), ctx)).toBe('done');
    expect(await cases.reopen(w.reviewer, w.org, c.caseId, await transition(cases, w.org, c.caseId, 'Otra vez'), ctx)).toBe('not_submitted');
    expect((await cases.caseDetail(w.org, w.ids.reviewer, c.caseId))?.state).toBe('draft');
    expect(await cases.withdraw(w.reviewer, w.org, c.caseId, await transition(cases, w.org, c.caseId, 'Duplicado de DEV-0002'), ctx)).toBe('done');
    expect(await cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft('x') }, ctx)).toBe('withdrawn');
    expect(await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx)).toBe('withdrawn');
    const events = (await streamEvents(w.org)).filter((e) => e.action === 'cases.case.reopened' || e.action === 'cases.case.withdrawn');
    expect(events.map((e) => [e.action, e.reason, e.new_values])).toEqual([
      ['cases.case.reopened', 'Falta un lote', { state: 'draft' }],
      ['cases.case.withdrawn', 'Duplicado de DEV-0002', { state: 'withdrawn' }],
    ]);
  });
});

describe('what a reader may do (permissions)', () => {
  const none = { edit: false, saveNeedsReason: false, submit: false, reopen: false, reopenApproved: false, withdraw: false, reassign: false, evaluate: false };
  const permissions = async (w: Awaited<ReturnType<typeof world>>, caseId: string, userId: string) => (await cases.caseDetail(w.org, userId, caseId))?.permissions;

  it('follows the commands: the reviewer edits, the assigned approver and the auditor only read, any approver reassigns', async () => {
    const w = await world();
    const report = await addVersion(w.org, { state: 'indexed' });
    const created = await cases.create(w.reviewer, w.org, { content: complete, documents: [{ role: 'deviation_report', versionId: report.versionId }], approverUserId: w.ids.approver }, ctx);
    if (typeof created === 'string') throw new Error(created);
    expect(await permissions(w, created.caseId, w.ids.reviewer)).toEqual({ ...none, edit: true, submit: true, withdraw: true, reassign: true });
    expect(await permissions(w, created.caseId, w.ids.approver)).toEqual({ ...none, reassign: true });
    expect(await permissions(w, created.caseId, w.ids.other)).toEqual(none);
    expect(await permissions(w, created.caseId, w.ids.auditor)).toEqual(none);

    const outcome = await cases.submit(w.reviewer, w.org, created.caseId, { expectedHeadRevisionId: created.revisionId }, ctx);
    expect(typeof outcome === 'object' && outcome.outcome).toBe('submitted');
    expect(await permissions(w, created.caseId, w.ids.reviewer)).toEqual({ ...none, edit: true, saveNeedsReason: true, reopen: true, withdraw: true, reassign: true, evaluate: true });
    expect(await permissions(w, created.caseId, w.ids.approver)).toEqual({ ...none, reassign: true });
    expect(await cases.withdraw(w.reviewer, w.org, created.caseId, await transition(cases, w.org, created.caseId, 'Duplicado'), ctx)).toBe('done');
    expect(await permissions(w, created.caseId, w.ids.reviewer)).toEqual(none);
  });

  it('a reviewer whose account is deactivated is offered nothing', async () => {
    const w = await world();
    const c = await newCase(w);
    await setAccountStatus(w.ids.reviewer, 'deactivated');
    expect(await permissions(w, c.caseId, w.ids.reviewer)).toEqual(none);
  });
});

describe('the role the audit trail records (CAS-D8)', () => {
  it('is the one that authorized the command, read in its transaction: review when held, approval to reassign another reviewer’s case', async () => {
    const w = await world();
    const own = await cases.create(w.as(w.ids.both), w.org, { content: draft() }, ctx);
    const theirs = await newCase(w);
    if (typeof own === 'string') throw new Error(own);
    expect(await cases.reassign(w.as(w.ids.both), w.org, theirs.caseId, await assignment(cases, w.org, theirs.caseId, w.ids.other, null, 'Reparto'), ctx)).toBe('done');
    const byApprover = await cases.create(w.as(w.ids.approver), w.org, { content: draft() }, ctx);
    if (typeof byApprover === 'string') throw new Error(byApprover);
    const events = await streamEvents(w.org);
    const roleOf = (action: string, caseId: string) => events.find((e) => e.action === action && e.object_id === caseId)?.actor_role;
    expect(roleOf('cases.case.created', own.caseId)).toBe('qa_reviewer');
    expect(roleOf('cases.case.assignment.changed', theirs.caseId)).toBe('qa_approver');
    expect(roleOf('cases.case.created', byApprover.caseId)).toBe('qa_approver');
    expect(roleOf('cases.case.created', theirs.caseId)).toBe('qa_reviewer');
  });
});

describe('assignment', () => {
  it('an approver or the reviewer reassigns, with a reason, to active members of the right roles, never one person in both', async () => {
    const w = await world();
    const c = await newCase(w);
    const gone = randomUUID();
    await addMember(w.org, gone, ['qa_reviewer']);
    await deactivateMember(w.org, gone);
    const reassign = async (actor: Actor, reviewerUserId: string, approverUserId: string | null, reason = 'Reparto de carga') =>
      cases.reassign(actor, w.org, c.caseId, await assignment(cases, w.org, c.caseId, reviewerUserId, approverUserId, reason), ctx);
    expect(await reassign(w.as(w.ids.other), w.ids.other, null)).toBe('forbidden');
    expect(await reassign(w.as(w.ids.admin), w.ids.other, null)).toBe('forbidden');
    expect(await reassign(w.reviewer, w.ids.reviewer, w.ids.approver, '')).toBe('invalid_reason');
    expect(await reassign(w.reviewer, w.ids.approver, w.ids.approver)).toBe('same_person');
    expect(await reassign(w.reviewer, w.ids.reviewer, w.ids.other)).toBe('invalid_approver');
    expect(await reassign(w.reviewer, w.ids.admin, null)).toBe('invalid_reviewer');
    expect(await reassign(w.reviewer, gone, null)).toBe('invalid_reviewer');
    expect(await reassign(w.reviewer, w.ids.reviewer, w.ids.approver)).toBe('done');
    expect(await reassign(w.reviewer, w.ids.reviewer, w.ids.approver)).toBe('unchanged');
    // The approver, who is not the reviewer, hands the case to another reviewer.
    expect(await reassign(w.as(w.ids.approver), w.ids.other, w.ids.approver)).toBe('done');
    const event = (await streamEvents(w.org)).filter((e) => e.action === 'cases.case.assignment.changed').at(-1);
    expect(event).toMatchObject({
      reason: 'Reparto de carga',
      old_values: { reviewer_user_id: w.ids.reviewer, approver_user_id: w.ids.approver },
      new_values: { reviewer_user_id: w.ids.other, approver_user_id: w.ids.approver },
    });
    // The database keeps the segregation even against a direct write.
    await expect(ownerQuery('update cases.cases set approver_user_id = reviewer_user_id where id = $1', [c.caseId])).rejects.toThrow(/check constraint/);
  });

  it("«Mi trabajo» lists the open cases the user reviews or is to approve; an assignee no longer active shows as nobody", async () => {
    const w = await world();
    const mine = await newCase(w);
    const withdrawn = await newCase(w);
    await cases.withdraw(w.reviewer, w.org, withdrawn.caseId, await transition(cases, w.org, withdrawn.caseId, 'Duplicado'), ctx);
    const handed = await newCase(w);
    await cases.reassign(w.reviewer, w.org, handed.caseId, await assignment(cases, w.org, handed.caseId, w.ids.other, null, 'Vacaciones'), ctx);
    const page = await cases.listCases(w.org, w.ids.reviewer, { mine: true });
    expect(page !== 'invalid' && page.items.map((i) => i.id)).toEqual([mine.caseId]);
    // The assigned approver follows the case in «Mi trabajo» too, while it is open.
    await cases.reassign(w.reviewer, w.org, mine.caseId, await assignment(cases, w.org, mine.caseId, w.ids.reviewer, w.ids.approver, 'Aprobará'), ctx);
    await cases.reassign(w.reviewer, w.org, withdrawn.caseId, await assignment(cases, w.org, withdrawn.caseId, w.ids.reviewer, w.ids.approver, 'Aprobará'), ctx);
    const approving = await cases.listCases(w.org, w.ids.approver, { mine: true });
    expect(approving !== 'invalid' && approving.items.map((i) => i.id)).toEqual([mine.caseId]);
    await deactivateMember(w.org, w.ids.other);
    const all = await cases.listCases(w.org, w.ids.reviewer, {});
    expect(all !== 'invalid' && all.total).toBe(3);
    expect(all !== 'invalid' && all.items.find((i) => i.id === handed.caseId)?.reviewer).toBeNull();
  });
});

describe('isolation between organizations', () => {
  it("another organization's scope reads and writes nothing of a case, even with its ids", async () => {
    const w = await world();
    const report = await addVersion(w.org, { state: 'indexed' });
    const c = await newCase(w, { content: complete, documents: [{ role: 'deviation_report', versionId: report.versionId }] });
    await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx);
    const them = await world();
    expect(await cases.caseDetail(them.org, them.ids.reviewer, c.caseId)).toBeUndefined();
    expect(await cases.saveRevision(them.reviewer, them.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft() }, ctx)).toBe('not_found');
    expect(await cases.submit(them.reviewer, them.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx)).toBe('not_found');
    expect(await cases.readRevision(them.org, them.ids.reviewer, c.caseId, c.revisionId)).toBeUndefined();
    const seen = await withTenant(app, them.org, them.ids.reviewer, async (trx) => ({
      cases: await trx.selectFrom('cases').select('id').execute(),
      revisions: await trx.selectFrom('revisions').select('id').execute(),
      links: await trx.selectFrom('revision_documents').select('revision_id').execute(),
      runs: await trx.selectFrom('rule_runs').select('id').execute(),
      snapshot: await revisionSnapshot(trx, w.org, c.revisionId),
    }));
    expect(seen).toEqual({ cases: [], revisions: [], links: [], runs: [], snapshot: undefined });
  });
});

describe('history and readiness', () => {
  it('lists revisions newest first with what each changed, reads an older one whole, and checks readiness without storing it', async () => {
    const w = await world();
    const report = await addVersion(w.org, { state: 'indexed' });
    const c = await newCase(w);
    const saved = await cases.saveRevision(
      w.reviewer,
      w.org,
      c.caseId,
      { expectedHeadRevisionId: c.revisionId, content: complete, documents: [{ role: 'deviation_report', versionId: report.versionId }] },
      ctx,
    );
    if (typeof saved === 'string') throw new Error(saved);
    const history = await cases.listRevisions(w.org, w.ids.reviewer, c.caseId);
    expect(history?.map((r) => r.number)).toEqual([2, 1]);
    expect(history?.[0]).toMatchObject({ documentsAdded: [{ role: 'deviation_report', evidenceKind: null, versionId: report.versionId }], documentsRemoved: [] });
    expect(history?.[0]?.changedFields).toContain('event.description');
    expect(history?.[1]).toMatchObject({ changedFields: [], documentsAdded: [] });
    expect((await cases.readRevision(w.org, w.ids.reviewer, c.caseId, c.revisionId))?.content.header.title).toBe(TITLE);
    const readiness = await cases.readiness(w.org, w.ids.reviewer, c.caseId);
    expect(readiness).toMatchObject({ id: null, revisionId: saved.revisionId, passed: true });
    const { rows } = await ownerQuery<{ n: number }>('select count(*)::int as n from cases.rule_runs where case_id = $1', [c.caseId]);
    expect(rows[0]?.n).toBe(0);
  });
});

describe('beginEvaluation (E4)', () => {
  it('freezes a submitted case for its submitted revision only; nothing edits, reopens or withdraws it meanwhile', async () => {
    const w = await world();
    const report = await addVersion(w.org, { state: 'indexed' });
    const c = await newCase(w, { content: complete, documents: [{ role: 'deviation_report', versionId: report.versionId }] });
    const begin = (revisionId: string) => withTenant(app, w.org, w.ids.reviewer, (trx) => beginEvaluation(trx, w.org, c.caseId, revisionId, w.ids.reviewer));
    expect(await begin(c.revisionId)).toBe('not_ready');
    await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx);
    expect(await begin(randomUUID())).toBe('stale');
    const snapshot = await begin(c.revisionId);
    expect(snapshot).toMatchObject({ caseId: c.caseId, revisionId: c.revisionId, contentSha256: c.contentSha256, ruleRun: { passed: true }, previouslyEvaluated: false, actorRole: 'qa_reviewer' });
    expect(await begin(c.revisionId)).toBe('in_progress');
    expect(await cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft(), reason: 'Cambio' }, ctx)).toBe('evaluation_in_progress');
    expect(await cases.reopen(w.reviewer, w.org, c.caseId, await transition(cases, w.org, c.caseId, 'Cambio'), ctx)).toBe('evaluation_in_progress');
    expect(await cases.withdraw(w.reviewer, w.org, c.caseId, await transition(cases, w.org, c.caseId, 'Cambio'), ctx)).toBe('evaluation_in_progress');
    expect((await cases.caseDetail(w.org, w.ids.reviewer, c.caseId))?.evaluationInProgress).toBe(true);
  });

  it('is for those who may write the case (CAS-D8): never its approver, an auditor, the administration or another reviewer', async () => {
    const w = await world();
    const report = await addVersion(w.org, { state: 'indexed' });
    const created = await cases.create(w.reviewer, w.org, { content: complete, documents: [{ role: 'deviation_report', versionId: report.versionId }], approverUserId: w.ids.approver }, ctx);
    if (typeof created === 'string') throw new Error(created);
    await cases.submit(w.reviewer, w.org, created.caseId, { expectedHeadRevisionId: created.revisionId }, ctx);
    const beginAs = (userId: string) => withTenant(app, w.org, userId, (trx) => beginEvaluation(trx, w.org, created.caseId, created.revisionId, userId));
    for (const userId of [w.ids.approver, w.ids.auditor, w.ids.admin, w.ids.other, randomUUID()]) expect(await beginAs(userId)).toBe('forbidden');
    // A reviewer whose account was deactivated may not either.
    await setAccountStatus(w.ids.reviewer, 'deactivated');
    expect(await beginAs(w.ids.reviewer)).toBe('forbidden');
    await setAccountStatus(w.ids.reviewer, 'active');
    expect(await beginAs(w.ids.reviewer)).toMatchObject({ revisionId: created.revisionId });
    // Another organization's case does not exist there.
    const elsewhere = await world();
    expect(await withTenant(app, elsewhere.org, elsewhere.ids.reviewer, (trx) => beginEvaluation(trx, elsewhere.org, created.caseId, created.revisionId, elsewhere.ids.reviewer))).toBe('not_found');
  });
});

describe('endEvaluation and the evaluated state (E4, CAS-D11)', () => {
  type World = Awaited<ReturnType<typeof world>>;
  const begin = (w: World, caseId: string, revisionId: string) => withTenant(app, w.org, w.ids.reviewer, (trx) => beginEvaluation(trx, w.org, caseId, revisionId, w.ids.reviewer));
  const end = (w: World, caseId: string, revisionId: string, outcome: EvaluationOutcome) => withTenant(app, w.org, null, (trx) => endEvaluation(trx, w.org, caseId, revisionId, outcome));
  const row = async (caseId: string) =>
    (await ownerQuery<{ state: string; evaluation_id: string | null; marked: boolean }>('select state, evaluation_id, evaluation_started_at is not null as marked from cases.cases where id = $1', [caseId])).rows[0];
  const completed = (evaluationId: string = randomUUID()): EvaluationOutcome => ({ kind: 'completed', evaluationId });
  const notCompleted: EvaluationOutcome = { kind: 'not_completed' };

  /** A submitted case with one completed evaluation: evaluated. */
  async function evaluatedCase(w: World) {
    const submitted = await submittedCase(w);
    const { c } = submitted;
    expect(typeof (await begin(w, c.caseId, c.revisionId))).toBe('object');
    const outcome = completed();
    expect(await end(w, c.caseId, c.revisionId, outcome)).toBe('done');
    return { ...submitted, evaluationId: (outcome as { evaluationId: string }).evaluationId };
  }

  it('begin, then a completed end: the case is evaluated with the evaluation’s id, still submitted, offered again and in «Mi trabajo»', async () => {
    const w = await world();
    const { c, evaluationId } = await evaluatedCase(w);
    expect(await row(c.caseId)).toEqual({ state: 'evaluated', evaluation_id: evaluationId, marked: false });
    const detail = await cases.caseDetail(w.org, w.ids.reviewer, c.caseId);
    expect(detail).toMatchObject({ state: 'evaluated', evaluationInProgress: false });
    expect(detail?.submittedAt).not.toBeNull();
    expect(detail?.permissions).toMatchObject({ evaluate: true, reopen: true, withdraw: true, submit: false });
    const mine = await cases.listCases(w.org, w.ids.reviewer, { mine: true });
    expect(mine !== 'invalid' && mine.items.map((i) => [i.id, i.state])).toEqual([[c.caseId, 'evaluated']]);
    expect(await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx)).toBe('already_submitted');
  });

  it('is idempotent: the same end again changes nothing, and any end without the mark changes nothing', async () => {
    const w = await world();
    const { c, evaluationId } = await evaluatedCase(w);
    expect(await end(w, c.caseId, c.revisionId, completed(evaluationId))).toBe('unchanged');
    expect(await end(w, c.caseId, c.revisionId, notCompleted)).toBe('unchanged');
    expect(await end(w, c.caseId, c.revisionId, completed())).toBe('not_in_progress');
    expect(await row(c.caseId)).toEqual({ state: 'evaluated', evaluation_id: evaluationId, marked: false });

    const other = await submittedCase(w);
    expect(await end(w, other.c.caseId, other.c.revisionId, completed())).toBe('not_in_progress');
    expect(await end(w, other.c.caseId, other.c.revisionId, notCompleted)).toBe('unchanged');
    expect(await row(other.c.caseId)).toEqual({ state: 'ready_for_evaluation', evaluation_id: null, marked: false });
  });

  it('a not completed end clears the mark and keeps the state it found: ready for evaluation, or evaluated', async () => {
    const w = await world();
    const { c } = await submittedCase(w);
    expect(typeof (await begin(w, c.caseId, c.revisionId))).toBe('object');
    expect(await end(w, c.caseId, c.revisionId, notCompleted)).toBe('done');
    expect(await row(c.caseId)).toEqual({ state: 'ready_for_evaluation', evaluation_id: null, marked: false });
    expect(await end(w, c.caseId, c.revisionId, notCompleted)).toBe('unchanged');

    const evaluated = await evaluatedCase(w);
    expect(await begin(w, evaluated.c.caseId, evaluated.c.revisionId)).toMatchObject({ previouslyEvaluated: true });
    expect(await end(w, evaluated.c.caseId, evaluated.c.revisionId, notCompleted)).toBe('done');
    expect(await row(evaluated.c.caseId)).toEqual({ state: 'evaluated', evaluation_id: evaluated.evaluationId, marked: false });
  });

  it('evaluates an evaluated case again, which knows it was evaluated, and keeps the new evaluation', async () => {
    const w = await world();
    const { c } = await evaluatedCase(w);
    expect(await begin(w, c.caseId, c.revisionId)).toMatchObject({ revisionId: c.revisionId, previouslyEvaluated: true });
    expect(await begin(w, c.caseId, c.revisionId)).toBe('in_progress');
    expect((await cases.caseDetail(w.org, w.ids.reviewer, c.caseId))?.permissions).toMatchObject({ evaluate: false, edit: false, reopen: false });
    const again = completed();
    expect(await end(w, c.caseId, c.revisionId, again)).toBe('done');
    expect(await row(c.caseId)).toEqual({ state: 'evaluated', evaluation_id: (again as { evaluationId: string }).evaluationId, marked: false });
  });

  it('refuses an end for another revision than the submitted one', async () => {
    const w = await world();
    const { c } = await submittedCase(w);
    await begin(w, c.caseId, c.revisionId);
    expect(await end(w, c.caseId, randomUUID(), completed())).toBe('stale');
    expect(await end(w, randomUUID(), c.revisionId, completed())).toBe('not_found');
    expect(await row(c.caseId)).toEqual({ state: 'ready_for_evaluation', evaluation_id: null, marked: true });
  });

  it('from evaluated, editing makes a new revision back in draft (SC-10) and forgets the evaluation', async () => {
    const w = await world();
    const { c, documents } = await evaluatedCase(w);
    const save = (reason?: string) => cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: retitled('Revisado tras la evaluación'), documents, reason }, ctx);
    expect(await save()).toBe('reason_required');
    const saved = await save('Corrige lo que señaló la evaluación');
    if (typeof saved === 'string') throw new Error(saved);
    expect(saved.number).toBe(2);
    expect(await row(c.caseId)).toEqual({ state: 'draft', evaluation_id: null, marked: false });
    expect(await cases.caseDetail(w.org, w.ids.reviewer, c.caseId)).toMatchObject({ state: 'draft', submittedAt: null, head: { number: 2 } });
  });

  it('from evaluated, reopening keeps the evaluation for that head: submitted again, it knows it was evaluated', async () => {
    const w = await world();
    const { c, evaluationId } = await evaluatedCase(w);
    expect(await cases.reopen(w.reviewer, w.org, c.caseId, await transition(cases, w.org, c.caseId, 'Falta un dato'), ctx)).toBe('done');
    expect(await row(c.caseId)).toEqual({ state: 'draft', evaluation_id: evaluationId, marked: false });
    expect(await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx)).toMatchObject({ outcome: 'submitted' });
    expect(await begin(w, c.caseId, c.revisionId)).toMatchObject({ previouslyEvaluated: true });
  });

  it('from evaluated, withdrawing and reassigning work as from ready for evaluation', async () => {
    const w = await world();
    const first = await evaluatedCase(w);
    expect(await cases.reassign(w.reviewer, w.org, first.c.caseId, await assignment(cases, w.org, first.c.caseId, w.ids.other, w.ids.approver, 'Vacaciones'), ctx)).toBe('done');
    const second = await evaluatedCase(w);
    expect(await cases.withdraw(w.reviewer, w.org, second.c.caseId, await transition(cases, w.org, second.c.caseId, 'Duplicado'), ctx)).toBe('done');
    expect(await row(second.c.caseId)).toMatchObject({ state: 'withdrawn', marked: false });
    expect(await begin(w, second.c.caseId, second.c.revisionId)).toBe('not_ready');
  });

  it('the database refuses an evaluated case without its evaluation, or not submitted', async () => {
    const w = await world();
    const { c } = await submittedCase(w);
    await expect(ownerQuery("update cases.cases set state = 'evaluated' where id = $1", [c.caseId])).rejects.toMatchObject({ code: '23514' });
    await expect(ownerQuery("update cases.cases set state = 'evaluated', evaluation_id = gen_random_uuid(), submitted_revision_id = null, submitted_at = null where id = $1", [c.caseId])).rejects.toMatchObject({ code: '23514' });
  });
});

/** A complete case with its deviation report, submitted and ready for evaluation. */
async function submittedCase(w: Awaited<ReturnType<typeof world>>) {
  const report = await addVersion(w.org, { state: 'indexed' });
  const documents = [{ role: 'deviation_report', versionId: report.versionId }];
  const c = await newCase(w, { content: complete, documents });
  const outcome = await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx);
  if (typeof outcome === 'string' || outcome.outcome !== 'submitted') throw new Error('not submitted');
  return { c, documents, report, outcome };
}

const retitled = (title: string) => ({ ...complete, header: { ...complete!.header, title } });

describe('a reason for every save once a submission passed', () => {
  it('also after reopening, and for each save in a row', async () => {
    const w = await world();
    const { c, documents } = await submittedCase(w);
    expect(await cases.reopen(w.reviewer, w.org, c.caseId, await transition(cases, w.org, c.caseId, 'Falta un lote'), ctx)).toBe('done');
    const save = (expected: string, title: string, reason?: string) =>
      cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: expected, content: retitled(title), documents, reason }, ctx);
    expect(await save(c.revisionId, 'Uno')).toBe('reason_required');
    const first = await save(c.revisionId, 'Uno', 'Lote añadido');
    if (typeof first === 'string') throw new Error(first);
    expect(await save(first.revisionId, 'Dos')).toBe('reason_required');
    expect(typeof (await save(first.revisionId, 'Dos', 'Título revisado'))).toBe('object');
  });

  it('not before: a blocked submission does not count', async () => {
    const w = await world();
    const c = await newCase(w);
    await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx);
    expect(typeof (await cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft('Sin motivo') }, ctx))).toBe('object');
  });
});

describe('who approves never authored (CAS-D8)', () => {
  it('the creator is never the approver', async () => {
    const w = await world();
    const created = await cases.create(w.as(w.ids.both), w.org, { content: draft() }, ctx);
    if (typeof created === 'string') throw new Error(created);
    const outcome = await cases.reassign(w.as(w.ids.both), w.org, created.caseId, await assignment(cases, w.org, created.caseId, w.ids.other, w.ids.both, 'Aprobará'), ctx);
    expect(outcome).toBe('same_person');
  });

  it('nor anyone who saved a revision of the case', async () => {
    const w = await world();
    const c = await newCase(w);
    await cases.reassign(w.reviewer, w.org, c.caseId, await assignment(cases, w.org, c.caseId, w.ids.both, null, 'Ayuda'), ctx);
    const saved = await cases.saveRevision(w.as(w.ids.both), w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft('Revisado') }, ctx);
    expect(typeof saved).toBe('object');
    const outcome = await cases.reassign(w.as(w.ids.both), w.org, c.caseId, await assignment(cases, w.org, c.caseId, w.ids.reviewer, w.ids.both, 'Aprobará'), ctx);
    expect(outcome).toBe('same_person');
  });

  it('and the assigned approver never edits, even as the creator', async () => {
    const w = await world();
    const c = await newCase(w);
    await cases.reassign(w.reviewer, w.org, c.caseId, await assignment(cases, w.org, c.caseId, w.ids.other, null, 'Vacaciones'), ctx);
    // A state no command reaches (reassign refuses it), written directly: the edit is still refused.
    await ownerQuery('update cases.cases set approver_user_id = created_by where id = $1', [c.caseId]);
    expect(await cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft('Mío') }, ctx)).toBe('forbidden');
  });
});

describe('revocation while a write runs', () => {
  it('a role change in course is waited for: the save then sees the actor is no longer a writer', { timeout: 20_000 }, async () => {
    const w = await world();
    const c = await newCase(w);
    const held = await holdOrganization(w.org, { userId: w.ids.reviewer, roles: ['auditor'] });
    const pending = cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft('Tarde') }, ctx);
    try {
      await blockedBy(held.pid, 1);
    } finally {
      await held.end();
    }
    expect(await pending).toBe('forbidden');
  });

  it('a deactivation in course is waited for: the reassignment then refuses the member', { timeout: 20_000 }, async () => {
    const w = await world();
    const c = await newCase(w);
    const held = await holdMembershipEnd(w.org, w.ids.other);
    const pending = cases.reassign(w.reviewer, w.org, c.caseId, await assignment(cases, w.org, c.caseId, w.ids.other, null, 'Vacaciones'), ctx);
    try {
      await blockedBy(held.pid, 1);
    } finally {
      await held.end();
    }
    expect(await pending).toBe('invalid_reviewer');
  });

  it('a deactivation that starts while the write runs waits until it commits', { timeout: 20_000 }, async () => {
    const w = await world();
    const c = await newCase(w);
    const head = await holdHead(w.org);
    const pending = cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft('En curso') }, ctx);
    try {
      await blockedBy(head.pid, 1);
      expect(await tryDeactivateMember(w.org, w.ids.reviewer, 300)).toBe(false);
    } finally {
      await head.end();
    }
    expect(typeof (await pending)).toBe('object');
  });

  it('a deactivated account neither writes nor is assigned, whatever its membership says', async () => {
    const w = await world();
    const c = await newCase(w);
    await setAccountStatus(w.ids.other, 'deactivated');
    expect(await cases.reassign(w.reviewer, w.org, c.caseId, await assignment(cases, w.org, c.caseId, w.ids.other, null, 'Vacaciones'), ctx)).toBe('invalid_reviewer');
    await setAccountStatus(w.ids.reviewer, 'deactivated');
    expect(await cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft('x') }, ctx)).toBe('forbidden');
  });
});

describe('evidence kind', () => {
  it('a change of kind alone is a new revision whose event and history name the link removed and added', async () => {
    const w = await world();
    const evidence = await addVersion(w.org, { state: 'indexed' });
    const link = (evidenceKind: string) => [{ role: 'evidence', versionId: evidence.versionId, evidenceKind }];
    const c = await newCase(w, { documents: link('batch_record') });
    const saved = await cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft(), documents: link('laboratory_result') }, ctx);
    if (typeof saved === 'string') throw new Error(saved);
    const event = (await streamEvents(w.org)).find((e) => e.action === 'cases.case.revision.saved');
    expect(event?.new_values).toMatchObject({
      changed_fields: [],
      documents_added: [{ role: 'evidence', evidence_kind: 'laboratory_result', version_id: evidence.versionId }],
      documents_removed: [{ role: 'evidence', evidence_kind: 'batch_record', version_id: evidence.versionId }],
    });
    expect((await cases.listRevisions(w.org, w.ids.reviewer, c.caseId))?.[0]).toMatchObject({
      documentsAdded: [{ role: 'evidence', evidenceKind: 'laboratory_result', versionId: evidence.versionId }],
      documentsRemoved: [{ role: 'evidence', evidenceKind: 'batch_record', versionId: evidence.versionId }],
    });
  });
});

describe('reads', () => {
  it('an approver who lost qa_approver shows as nobody', async () => {
    const w = await world();
    const created = await cases.create(w.reviewer, w.org, { content: draft(), approverUserId: w.ids.approver }, ctx);
    if (typeof created === 'string') throw new Error(created);
    await (await holdOrganization(w.org, { userId: w.ids.approver, roles: ['qa_reviewer'] })).end();
    expect((await cases.caseDetail(w.org, w.ids.reviewer, created.caseId))?.approver).toBeNull();
  });

  it('a cursor whose id is not a UUID is invalid', async () => {
    const w = await world();
    expect(await cases.listCases(w.org, w.ids.reviewer, {}, { cursor: `1.${'-'.repeat(36)}` })).toBe('invalid');
  });

  it('whether the case exists is answered without verifying its revisions, which its audit trail needs (CAS-D10)', async () => {
    const w = await world();
    const c = await newCase(w);
    await tamper(c.revisionId, `jsonb_set(content, '{header,title}', '"Cambiado"')`);
    await expect(cases.caseDetail(w.org, w.ids.auditor, c.caseId)).rejects.toThrow(CaseIntegrityError);
    const header = (org: string, caseId: string) => withTenant(app, org, null, (trx) => caseHeader(trx, org, caseId));
    expect((await header(w.org, c.caseId))?.caseId).toBe(c.caseId);
    const another = await world();
    expect(await header(another.org, c.caseId)).toBeUndefined();
    expect(await header(w.org, 'not-a-uuid')).toBeUndefined();
  });

  it('a linked version that is gone fails the read instead of showing a state', async () => {
    const w = await world();
    const report = await addVersion(w.org, { state: 'indexed' });
    const c = await newCase(w, { documents: [{ role: 'deviation_report', versionId: report.versionId }] });
    await deleteVersion(report.versionId);
    await expect(cases.caseDetail(w.org, w.ids.reviewer, c.caseId)).rejects.toThrow(/missing/);
  });
});

describe('submission order and concurrency', () => {
  it('a stale head is reported before the case being already submitted', async () => {
    const w = await world();
    const { c } = await submittedCase(w);
    expect(await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: randomUUID() }, ctx)).toBe('stale');
  });

  it('a save on an older head is stale even while the newer one is being evaluated, or once withdrawn', async () => {
    const w = await world();
    const { c } = await submittedCase(w);
    const save = (head: string) => cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: head, content: draft('Otro'), reason: 'Cambio' }, ctx);
    await withTenant(app, w.org, w.ids.reviewer, (trx) => beginEvaluation(trx, w.org, c.caseId, c.revisionId, w.ids.reviewer));
    expect(await save(randomUUID())).toBe('stale');
    expect(await save(c.revisionId)).toBe('evaluation_in_progress');
    await withTenant(app, w.org, null, (trx) => endEvaluation(trx, w.org, c.caseId, c.revisionId, { kind: 'not_completed' }));
    expect(await cases.withdraw(w.reviewer, w.org, c.caseId, await transition(cases, w.org, c.caseId, 'Duplicado'), ctx)).toBe('done');
    expect(await save(randomUUID())).toBe('stale');
    expect(await save(c.revisionId)).toBe('withdrawn');
  });

  it('of two people who loaded the same assignment, the second never undoes the first', async () => {
    const w = await world();
    const c = await newCase(w);
    const reassign = (actor: Actor, change: Omit<Parameters<typeof cases.reassign>[3], 'reason'>) => cases.reassign(actor, w.org, c.caseId, { ...change, reason: 'Reparto' }, ctx);
    const assigned = async () => {
      const d = await cases.caseDetail(w.org, w.ids.reviewer, c.caseId);
      return [d?.reviewer?.userId ?? null, d?.approver?.userId ?? null];
    };
    // Both saw the reviewer and nobody to approve. One assigns the approver; the other, only the reviewer.
    expect(await reassign(w.as(w.ids.both), { approver: { expected: null, userId: w.ids.approver } })).toBe('done');
    expect(await reassign(w.reviewer, { reviewer: { expected: w.ids.reviewer, userId: w.ids.other } })).toBe('done');
    expect(await assigned()).toEqual([w.ids.other, w.ids.approver]);
    // On the same field, or with a field that is no longer what the page showed, nothing changes.
    expect(await reassign(w.as(w.ids.both), { approver: { expected: null, userId: w.ids.both } })).toBe('case_changed');
    expect(await reassign(w.as(w.ids.both), { reviewer: { expected: w.ids.reviewer, userId: w.ids.reviewer }, approver: { expected: w.ids.approver, userId: null } })).toBe('case_changed');
    expect(await assigned()).toEqual([w.ids.other, w.ids.approver]);
    const events = (await streamEvents(w.org)).filter((e) => e.action === 'cases.case.assignment.changed');
    expect(events.map((e) => e.new_values)).toEqual([
      { reviewer_user_id: w.ids.reviewer, approver_user_id: w.ids.approver },
      { reviewer_user_id: w.ids.other, approver_user_id: w.ids.approver },
    ]);
    // Someone who can no longer act shows as nobody, and is replaced from there.
    await deactivateMember(w.org, w.ids.approver);
    expect(await assigned()).toEqual([w.ids.other, null]);
    expect(await reassign(w.as(w.ids.both), { approver: { expected: w.ids.approver, userId: w.ids.both } })).toBe('case_changed');
    expect(await reassign(w.as(w.ids.both), { approver: { expected: null, userId: w.ids.both } })).toBe('done');
    expect(await assigned()).toEqual([w.ids.other, w.ids.both]);
  });

  it('an approver who can no longer approve, shown as nobody, may become the reviewer, and leaves the approval for good', async () => {
    const w = await world();
    const c = await newCase(w);
    const reassign = (change: Omit<Parameters<typeof cases.reassign>[3], 'reason'>) => cases.reassign(w.as(w.ids.both), w.org, c.caseId, { ...change, reason: 'Reparto' }, ctx);
    expect(await reassign({ approver: { expected: null, userId: w.ids.approver } })).toBe('done');
    // While they can approve, the two are never one person.
    expect(await reassign({ reviewer: { expected: w.ids.reviewer, userId: w.ids.approver } })).toBe('same_person');
    await (await holdOrganization(w.org, { userId: w.ids.approver, roles: ['qa_reviewer'] })).end();
    expect(await reassign({ reviewer: { expected: w.ids.reviewer, userId: w.ids.approver } })).toBe('done');
    // With the role back, they are the reviewer only.
    await (await holdOrganization(w.org, { userId: w.ids.approver, roles: ['qa_approver', 'qa_reviewer'] })).end();
    const detail = await cases.caseDetail(w.org, w.ids.reviewer, c.caseId);
    expect([detail?.reviewer?.userId, detail?.approver]).toEqual([w.ids.approver, null]);
  });

  it("the rules' now is taken after the case's lock, not when the transaction began", { timeout: 20_000 }, async () => {
    const w = await world();
    const report = await addVersion(w.org, { state: 'indexed' });
    const c = await newCase(w, { content: complete, documents: [{ role: 'deviation_report', versionId: report.versionId }] });
    const held = await holdCase(c.caseId);
    const pending = cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx);
    let released: Date;
    try {
      await blockedBy(held.pid, 1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      released = (await ownerQuery<{ at: Date }>("select date_trunc('milliseconds', clock_timestamp()) as at")).rows[0]?.at as Date;
    } finally {
      await held.end();
    }
    const outcome = await pending;
    if (typeof outcome === 'string') throw new Error(outcome);
    expect(new Date(outcome.ruleRun.submittedAt).getTime()).toBeGreaterThanOrEqual(released.getTime());
  });

  it('two cases created at once get consecutive numbers', { timeout: 20_000 }, async () => {
    const w = await world();
    await newCase(w);
    const head = await holdHead(w.org);
    const pending = [newCase(w), newCase(w)];
    try {
      await blockedBy(head.pid, 2);
    } finally {
      await head.end();
    }
    expect((await Promise.all(pending)).map((c) => c.reference).sort()).toEqual(['DEV-0002', 'DEV-0003']);
  });

  it('a save and a submission on the same head run one after the other', { timeout: 20_000 }, async () => {
    const w = await world();
    const report = await addVersion(w.org, { state: 'indexed' });
    const documents = [{ role: 'deviation_report', versionId: report.versionId }];
    const c = await newCase(w, { content: complete, documents });
    const head = await holdHead(w.org);
    const pending = [
        cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: retitled('Cambio'), documents }, ctx),
        cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx),
      ];
    try {
      await blockedBy(head.pid, 2);
    } finally {
      await head.end();
    }
    const [save, submit] = await Promise.all(pending);
    const detail = await cases.caseDetail(w.org, w.ids.reviewer, c.caseId);
    if (submit === 'stale') {
      // The save went first: a new draft head, never submitted.
      expect(typeof save).toBe('object');
      expect(detail).toMatchObject({ state: 'draft', head: { number: 2 }, lastRuleRun: null });
    } else {
      // The submission went first: the save, without a reason, is refused and the case stays submitted.
      expect(submit).toMatchObject({ outcome: 'submitted' });
      expect(save).toBe('reason_required');
      expect(detail).toMatchObject({ state: 'ready_for_evaluation', head: { number: 1 } });
    }
  });

  it('a reassignment is allowed while E4 evaluates: assignment is not content', async () => {
    const w = await world();
    const { c } = await submittedCase(w);
    expect(typeof (await withTenant(app, w.org, w.ids.reviewer, (trx) => beginEvaluation(trx, w.org, c.caseId, c.revisionId, w.ids.reviewer)))).toBe('object');
    expect(await cases.reassign(w.reviewer, w.org, c.caseId, await assignment(cases, w.org, c.caseId, w.ids.other, w.ids.approver, 'Vacaciones'), ctx)).toBe('done');
  });
});

describe('the approval states (E5, CAS-D12)', () => {
  type World = Awaited<ReturnType<typeof world>>;
  const row = async (caseId: string) =>
    (
      await ownerQuery<{ state: string; evaluation_id: string | null; head_revision_id: string; submitted_revision_id: string | null; approver_user_id: string | null }>(
        'select state, evaluation_id, head_revision_id, submitted_revision_id, approver_user_id from cases.cases where id = $1',
        [caseId],
      )
    ).rows[0];
  const begin = (w: World, caseId: string, input: { revisionId: string; evaluationId: string; actorUserId?: string }) =>
    withTenant(app, w.org, input.actorUserId ?? w.ids.reviewer, (trx) => beginApproval(trx, w.org, caseId, { actorUserId: w.ids.reviewer, ...input }));
  const end = (w: World, caseId: string, revisionId: string, outcome: ApprovalOutcome) => withTenant(app, w.org, null, (trx) => endApproval(trx, w.org, caseId, revisionId, outcome));
  const endEvaluationOf = (w: World, caseId: string, revisionId: string, outcome: EvaluationOutcome) => withTenant(app, w.org, null, (trx) => endEvaluation(trx, w.org, caseId, revisionId, outcome));
  const permissions = async (w: World, caseId: string, userId: string) => (await cases.caseDetail(w.org, userId, caseId))?.permissions;
  const none = { edit: false, saveNeedsReason: false, submit: false, reopen: false, reopenApproved: false, withdraw: false, reassign: false, evaluate: false };

  /** A complete case created by the world's reviewer with `approver` assigned, submitted and evaluated (a completed evaluation of its revision 1). */
  async function evaluated(w: World, approver: string | null = w.ids.approver) {
    const report = await addVersion(w.org, { state: 'indexed' });
    const created = await cases.create(w.reviewer, w.org, { content: complete, documents: [{ role: 'deviation_report', versionId: report.versionId }], approverUserId: approver }, ctx);
    if (typeof created === 'string') throw new Error(created);
    const submitted = await cases.submit(w.reviewer, w.org, created.caseId, { expectedHeadRevisionId: created.revisionId }, ctx);
    if (typeof submitted === 'string' || submitted.outcome !== 'submitted') throw new Error('not submitted');
    const evaluationId = randomUUID();
    expect(typeof (await withTenant(app, w.org, w.ids.reviewer, (trx) => beginEvaluation(trx, w.org, created.caseId, created.revisionId, w.ids.reviewer)))).toBe('object');
    expect(await withTenant(app, w.org, null, (trx) => endEvaluation(trx, w.org, created.caseId, created.revisionId, { kind: 'completed', evaluationId }))).toBe('done');
    return { ...created, evaluationId, ruleRunId: submitted.ruleRun.id as string };
  }

  /** An evaluated case moved to in_approval by its reviewer. */
  async function inApproval(w: World) {
    const c = await evaluated(w);
    expect(await begin(w, c.caseId, c)).toBe('done');
    return c;
  }

  it('evaluated → in_approval → returned → evaluated → in_approval → approved → review_approved; each end repeated is unchanged', async () => {
    const w = await world();
    const c = await evaluated(w);
    expect(await begin(w, c.caseId, c)).toBe('done');
    expect(await row(c.caseId)).toMatchObject({ state: 'in_approval', evaluation_id: c.evaluationId, submitted_revision_id: c.revisionId });
    expect(await end(w, c.caseId, c.revisionId, 'returned')).toBe('done');
    expect(await row(c.caseId)).toMatchObject({ state: 'evaluated', evaluation_id: c.evaluationId, submitted_revision_id: c.revisionId });
    expect(await end(w, c.caseId, c.revisionId, 'returned')).toBe('unchanged');
    expect(await end(w, c.caseId, c.revisionId, 'approved')).toBe('not_in_approval');

    expect(await begin(w, c.caseId, c)).toBe('done');
    expect(await end(w, c.caseId, c.revisionId, 'approved')).toBe('done');
    expect(await row(c.caseId)).toMatchObject({ state: 'review_approved', evaluation_id: c.evaluationId, submitted_revision_id: c.revisionId });
    expect(await end(w, c.caseId, c.revisionId, 'approved')).toBe('unchanged');
    expect(await end(w, c.caseId, c.revisionId, 'returned')).toBe('not_in_approval');
    expect(await end(w, c.caseId, randomUUID(), 'approved')).toBe('stale');
    expect(await end(w, randomUUID(), c.revisionId, 'approved')).toBe('not_found');
    expect(await begin(w, c.caseId, c)).toBe('not_ready');
    // Neither channel records an event: reviews does, in the same transaction.
    expect((await streamEvents(w.org)).filter((e) => e.object_id === c.caseId).map((e) => e.action)).toEqual(['cases.case.created', 'cases.case.submitted']);
  });

  it('a repeated end of the evaluation in approval or approved is unchanged and leaves the approval alone', async () => {
    const w = await world();
    const c = await inApproval(w);
    for (const state of ['in_approval', 'review_approved']) {
      if (state === 'review_approved') expect(await end(w, c.caseId, c.revisionId, 'approved')).toBe('done');
      expect(await endEvaluationOf(w, c.caseId, c.revisionId, { kind: 'completed', evaluationId: c.evaluationId })).toBe('unchanged');
      expect(await endEvaluationOf(w, c.caseId, c.revisionId, { kind: 'not_completed' })).toBe('unchanged');
      expect(await endEvaluationOf(w, c.caseId, c.revisionId, { kind: 'completed', evaluationId: randomUUID() })).toBe('not_in_progress');
      expect(await row(c.caseId)).toMatchObject({ state, evaluation_id: c.evaluationId, submitted_revision_id: c.revisionId });
    }
  });

  it('beginApproval needs the evaluated revision and evaluation, an assigned approver, an editor and no evaluation in progress', async () => {
    const w = await world();
    const c = await evaluated(w);
    expect(await begin(w, c.caseId, { ...c, revisionId: randomUUID() })).toBe('stale');
    expect(await begin(w, c.caseId, { ...c, evaluationId: randomUUID() })).toBe('stale');
    for (const actorUserId of [w.ids.approver, w.ids.auditor, w.ids.admin, w.ids.other]) expect(await begin(w, c.caseId, { ...c, actorUserId })).toBe('forbidden');
    const without = await evaluated(w, null);
    expect(await begin(w, without.caseId, without)).toBe('approver_required');
    // An evaluation in progress (evaluating again) holds it back.
    expect(typeof (await withTenant(app, w.org, w.ids.reviewer, (trx) => beginEvaluation(trx, w.org, c.caseId, c.revisionId, w.ids.reviewer)))).toBe('object');
    expect(await begin(w, c.caseId, c)).toBe('not_ready');
    const submitted = await submittedCase(w);
    expect(await begin(w, submitted.c.caseId, { revisionId: submitted.c.revisionId, evaluationId: randomUUID() })).toBe('not_ready');
    expect(await begin(w, randomUUID(), c)).toBe('not_found');
    expect((await row(c.caseId))?.state).toBe('evaluated');
  });

  it('in approval, nothing but returning, approving and reassigning changes the case; it is in «Mi trabajo»', async () => {
    const w = await world();
    const c = await inApproval(w);
    expect(await cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft('Otro'), reason: 'Cambio' }, ctx)).toBe('in_approval');
    expect(await cases.withdraw(w.reviewer, w.org, c.caseId, await transition(cases, w.org, c.caseId, 'Duplicado'), ctx)).toBe('in_approval');
    expect(await cases.reopen(w.reviewer, w.org, c.caseId, await transition(cases, w.org, c.caseId, 'Cambio'), ctx)).toBe('in_approval');
    expect(await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx)).toBe('already_submitted');
    expect(await withTenant(app, w.org, w.ids.reviewer, (trx) => beginEvaluation(trx, w.org, c.caseId, c.revisionId, w.ids.reviewer))).toBe('not_ready');
    expect(await permissions(w, c.caseId, w.ids.reviewer)).toEqual({ ...none, reassign: true });
    expect(await permissions(w, c.caseId, w.ids.approver)).toEqual({ ...none, reassign: true });
    for (const userId of [w.ids.reviewer, w.ids.approver]) {
      const mine = await cases.listCases(w.org, userId, { mine: true });
      expect(mine !== 'invalid' && mine.items.map((i) => [i.id, i.state])).toEqual([[c.caseId, 'in_approval']]);
    }
    // Nobody may leave it without an approver while it waits for one.
    expect(await cases.reassign(w.reviewer, w.org, c.caseId, await assignment(cases, w.org, c.caseId, w.ids.reviewer, null, 'Sin aprobador'), ctx)).toBe('approver_required');
    // Reassigning the approver while it waits works (REV-D5); the case stays in approval.
    expect(await cases.reassign(w.reviewer, w.org, c.caseId, await assignment(cases, w.org, c.caseId, w.ids.reviewer, w.ids.both, 'Vacaciones'), ctx)).toBe('done');
    expect(await row(c.caseId)).toMatchObject({ state: 'in_approval', approver_user_id: w.ids.both });
  });

  it('approved, it only reopens, with a reason, into revision n + 1 with the same hash, back in draft without its evaluation; revision n stays verified', async () => {
    const w = await world();
    const c = await inApproval(w);
    expect(await end(w, c.caseId, c.revisionId, 'approved')).toBe('done');
    expect(await cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft('Otro'), reason: 'Cambio' }, ctx)).toBe('review_approved');
    expect(await cases.withdraw(w.reviewer, w.org, c.caseId, await transition(cases, w.org, c.caseId, 'Duplicado'), ctx)).toBe('review_approved');
    expect(await withTenant(app, w.org, w.ids.reviewer, (trx) => beginEvaluation(trx, w.org, c.caseId, c.revisionId, w.ids.reviewer))).toBe('not_ready');
    expect(await permissions(w, c.caseId, w.ids.reviewer)).toEqual({ ...none, reopenApproved: true, reassign: true });
    expect(await permissions(w, c.caseId, w.ids.approver)).toEqual({ ...none, reassign: true });
    const mine = await cases.listCases(w.org, w.ids.reviewer, { mine: true });
    expect(mine !== 'invalid' && mine.items).toEqual([]);
    const listed = await cases.listCases(w.org, w.ids.reviewer, { state: 'review_approved' });
    expect(listed !== 'invalid' && listed.items.map((i) => i.id)).toEqual([c.caseId]);

    expect(await cases.reopen(w.as(w.ids.approver), w.org, c.caseId, await transition(cases, w.org, c.caseId, 'Corregir'), ctx)).toBe('forbidden');
    expect(await cases.reopen(w.reviewer, w.org, c.caseId, await transition(cases, w.org, c.caseId, '  '), ctx)).toBe('reason_required');
    expect(await cases.reopen(w.reviewer, w.org, c.caseId, await transition(cases, w.org, c.caseId, 'Nuevo lote afectado'), ctx)).toBe('done');
    const after = await row(c.caseId);
    expect(after).toMatchObject({ state: 'draft', evaluation_id: null, submitted_revision_id: null });
    const history = await cases.listRevisions(w.org, w.ids.reviewer, c.caseId);
    expect(history?.map((r) => [r.id === after?.head_revision_id, r.number, r.contentSha256, r.changeReason, r.createdBy.userId, r.changedFields, r.documentsAdded])).toEqual([
      [true, 2, c.contentSha256, 'Nuevo lote afectado', w.ids.reviewer, [], []],
      [false, 1, c.contentSha256, null, w.ids.reviewer, [], expect.any(Array)],
    ]);
    const { rows: parents } = await ownerQuery<{ parent_revision_id: string }>('select parent_revision_id from cases.revisions where id = $1', [after?.head_revision_id]);
    expect(parents[0]?.parent_revision_id).toBe(c.revisionId);
    // The approved revision is untouched: it still reads, verified against its hash, with its rule run.
    expect(await withTenant(app, w.org, w.ids.reviewer, (trx) => revisionSnapshot(trx, w.org, c.revisionId))).toMatchObject({ revisionId: c.revisionId, number: 1, contentSha256: c.contentSha256, ruleRun: { id: c.ruleRunId } });
    const head = await cases.readRevision(w.org, w.ids.reviewer, c.caseId, after?.head_revision_id as string);
    expect(head?.documents.map((d) => d.versionId)).toEqual((await cases.readRevision(w.org, w.ids.reviewer, c.caseId, c.revisionId))?.documents.map((d) => d.versionId));
    const reopened = (await streamEvents(w.org)).filter((e) => e.object_id === c.caseId && e.action === 'cases.case.reopened');
    expect(reopened.map((e) => [e.reason, e.old_values, e.new_values])).toEqual([
      ['Nuevo lote afectado', { state: 'review_approved', revision_id: c.revisionId }, { state: 'draft', revision_id: after?.head_revision_id, number: 2, content_sha256: c.contentSha256 }],
    ]);
    // A new cycle: submitted again, the new revision has no evaluation yet.
    expect(await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: after?.head_revision_id as string }, ctx)).toMatchObject({ outcome: 'submitted' });
    expect(await withTenant(app, w.org, w.ids.reviewer, (trx) => beginEvaluation(trx, w.org, c.caseId, after?.head_revision_id as string, w.ids.reviewer))).toMatchObject({ number: 2, previouslyEvaluated: false });
  });

  it('a page that still shows the case evaluated reopens nothing once it was approved, and withdraws nothing it did not show (CAS-D3)', async () => {
    const w = await world();
    const c = await evaluated(w);
    const seen = await transition(cases, w.org, c.caseId, 'Falta un registro');
    expect(await begin(w, c.caseId, c)).toBe('done');
    expect(await end(w, c.caseId, c.revisionId, 'approved')).toBe('done');
    for (const command of ['reopen', 'withdraw'] as const) expect(await cases[command](w.reviewer, w.org, c.caseId, seen, ctx)).toBe('case_changed');
    expect(await row(c.caseId)).toMatchObject({ state: 'review_approved', head_revision_id: c.revisionId, evaluation_id: c.evaluationId });
    expect((await streamEvents(w.org)).filter((e) => e.action === 'cases.case.reopened' || e.action === 'cases.case.withdrawn')).toEqual([]);

    // The user reads what it means now and asks for it: revision 2. The page of before is on an older head.
    expect(await cases.reopen(w.reviewer, w.org, c.caseId, await transition(cases, w.org, c.caseId, 'Falta un registro'), ctx)).toBe('done');
    for (const command of ['reopen', 'withdraw'] as const) expect(await cases[command](w.reviewer, w.org, c.caseId, { ...seen, expectedState: 'draft' }, ctx)).toBe('stale');
    expect((await row(c.caseId))?.state).toBe('draft');
  });

  it('the database refuses an approval state without its evaluation, or not submitted', async () => {
    const w = await world();
    const c = await evaluated(w);
    for (const state of ['in_approval', 'review_approved']) {
      await expect(ownerQuery('update cases.cases set state = $2, evaluation_id = null where id = $1', [c.caseId, state])).rejects.toMatchObject({ code: '23514' });
      await expect(ownerQuery('update cases.cases set state = $2, submitted_revision_id = null, submitted_at = null where id = $1', [c.caseId, state])).rejects.toMatchObject({ code: '23514' });
      await expect(ownerQuery("update cases.cases set state = $2, evaluation_started_at = now() where id = $1", [c.caseId, state])).rejects.toMatchObject({ code: '23514' });
    }
  });

  it('reviewAccess says what caseDetail’s permissions say, for the creator, the reviewer, the approver, an auditor and a member with both QA roles', async () => {
    const w = await world();
    const c = await evaluated(w);
    // The creator hands the review to a member who reviews and approves.
    expect(await cases.reassign(w.reviewer, w.org, c.caseId, await assignment(cases, w.org, c.caseId, w.ids.both, w.ids.approver, 'Reparto'), ctx)).toBe('done');
    const expected = {
      [w.ids.reviewer]: { isEditor: true, editsAs: 'qa_reviewer', isAssignedApprover: false, roles: ['qa_reviewer'] },
      [w.ids.both]: { isEditor: true, editsAs: 'qa_reviewer', isAssignedApprover: false, roles: ['qa_approver', 'qa_reviewer'] },
      [w.ids.approver]: { isEditor: false, editsAs: null, isAssignedApprover: true, roles: ['qa_approver'] },
      [w.ids.auditor]: { isEditor: false, editsAs: null, isAssignedApprover: false, roles: ['auditor'] },
    };
    for (const [userId, standing] of Object.entries(expected)) {
      const access = await withTenant(app, w.org, userId, (trx) => reviewAccess(trx, w.org, c.caseId, userId, { lock: false }));
      expect({ ...access, roles: [...(access?.roles ?? [])].sort() }).toMatchObject({ ...standing, case: { caseId: c.caseId, state: 'evaluated', evaluationId: c.evaluationId, reviewerUserId: w.ids.both, approverUserId: w.ids.approver } });
      const allowed = await permissions(w, c.caseId, userId);
      // Evaluated: an editor may evaluate and reopen; nobody else may.
      expect([access?.editsAs !== null, access?.editsAs !== null]).toEqual([allowed?.evaluate, allowed?.reopen]);
    }
    // With `lock`, the case's row and the user's membership are held until the caller's transaction ends.
    await withTenant(app, w.org, w.ids.both, async (trx) => {
      expect(await reviewAccess(trx, w.org, c.caseId, w.ids.both, { lock: true })).toMatchObject({ editsAs: 'qa_reviewer' });
      await expect(ownerQuery('select id from cases.cases where id = $1 for update nowait', [c.caseId])).rejects.toMatchObject({ code: '55P03' });
      expect(await tryDeactivateMember(w.org, w.ids.both, 300)).toBe(false);
    });
    // Without it nothing is held, so it also runs in a read-only snapshot (REV-D6).
    await withTenant(
      app,
      w.org,
      w.ids.both,
      async (trx) => {
        expect(await reviewAccess(trx, w.org, c.caseId, w.ids.both, { lock: false })).toMatchObject({ editsAs: 'qa_reviewer', roles: expect.arrayContaining(['qa_reviewer']) as string[] });
        expect(await tryDeactivateMember(w.org, w.ids.both, 300)).toBe(true);
      },
      { snapshot: true },
    );
    const elsewhere = await world();
    expect(await withTenant(app, elsewhere.org, elsewhere.ids.reviewer, (trx) => reviewAccess(trx, elsewhere.org, c.caseId, elsewhere.ids.reviewer, { lock: false }))).toBeUndefined();
  });

  it('caseAuthors, caseHeader and ruleRun read the case as stored, nothing of another organization', async () => {
    const w = await world();
    const c = await evaluated(w);
    expect(await cases.reopen(w.reviewer, w.org, c.caseId, await transition(cases, w.org, c.caseId, 'Reparto'), ctx)).toBe('done');
    expect(await cases.reassign(w.reviewer, w.org, c.caseId, await assignment(cases, w.org, c.caseId, w.ids.both, w.ids.approver, 'Reparto'), ctx)).toBe('done');
    const saved = await cases.saveRevision(w.as(w.ids.both), w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: retitled('Revisado'), documents: [], reason: 'Título' }, ctx);
    if (typeof saved === 'string') throw new Error(saved);
    // The creator takes the review back and saves revision 3: who saved revision 2 is still an author, and never approves.
    expect(await cases.reassign(w.as(w.ids.approver), w.org, c.caseId, await assignment(cases, w.org, c.caseId, w.ids.reviewer, w.ids.approver, 'Vuelve'), ctx)).toBe('done');
    const third = await cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: saved.revisionId, content: retitled('Revisado de nuevo'), documents: [], reason: 'Título' }, ctx);
    if (typeof third === 'string') throw new Error(third);
    expect(third.number).toBe(3);
    expect(await cases.reassign(w.reviewer, w.org, c.caseId, await assignment(cases, w.org, c.caseId, w.ids.reviewer, w.ids.both, 'Aprobará'), ctx)).toBe('same_person');
    const read = <T>(fn: (trx: Transaction<CasesDB>) => Promise<T>) => withTenant(app, w.org, w.ids.reviewer, fn);
    expect((await read((trx) => caseAuthors(trx, w.org, c.caseId))).sort()).toEqual([w.ids.reviewer, w.ids.both].sort());
    expect(await read((trx) => caseHeader(trx, w.org, c.caseId))).toEqual({
      caseId: c.caseId,
      reference: c.reference,
      title: 'Revisado de nuevo',
      state: 'draft',
      headRevisionId: third.revisionId,
      submittedRevisionId: null,
      submittedAt: null,
      evaluationId: null,
      evaluationInProgress: false,
      createdBy: w.ids.reviewer,
      reviewerUserId: w.ids.reviewer,
      approverUserId: w.ids.approver,
    });
    expect(await read((trx) => ruleRun(trx, w.org, c.ruleRunId))).toMatchObject({ id: c.ruleRunId, revisionId: c.revisionId, passed: true });
    expect(await read((trx) => ruleRun(trx, w.org, randomUUID()))).toBeUndefined();
    const elsewhere = await world();
    const there = <T>(fn: (trx: Transaction<CasesDB>) => Promise<T>) => withTenant(app, elsewhere.org, elsewhere.ids.reviewer, fn);
    expect(await there((trx) => caseAuthors(trx, elsewhere.org, c.caseId))).toEqual([]);
    expect(await there((trx) => caseHeader(trx, elsewhere.org, c.caseId))).toBeUndefined();
    expect(await there((trx) => ruleRun(trx, elsewhere.org, c.ruleRunId))).toBeUndefined();
  });
});