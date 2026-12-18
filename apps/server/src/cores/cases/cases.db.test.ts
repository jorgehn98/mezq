import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import type { DB as CasesDB } from '../../kernel/db/types/cases.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { urls } from '../../kernel/testing/db.ts';
import { holdHead, streamEvents } from '../audit/testing.ts';
import { addVersion, setVersionState } from '../documents/testing.ts';
import { addMember, addOrganization, deactivateMember } from '../organizations/testing.ts';
import { beginEvaluation, CaseIntegrityError, createCases, revisionSnapshot, type Actor } from './index.ts';
import { SYNTHETIC_CASES } from './rules/fixtures.ts';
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

/** An organization with a reviewer, an approver, another reviewer, an administrator and an auditor. */
async function world() {
  const org = await addOrganization();
  const ids = { reviewer: randomUUID(), approver: randomUUID(), other: randomUUID(), admin: randomUUID(), auditor: randomUUID() };
  await addMember(org, ids.reviewer, ['qa_reviewer']);
  await addMember(org, ids.approver, ['qa_approver']);
  await addMember(org, ids.other, ['qa_reviewer']);
  await addMember(org, ids.admin, ['org_admin']);
  await addMember(org, ids.auditor, ['auditor']);
  const as = (userId: string, role = 'qa_reviewer'): Actor => ({ userId, name: 'Test', email: 'test@example.test', role });
  return { org, ids, as, reviewer: as(ids.reviewer) };
}

/** A case created by the world's reviewer; fails the test on a refusal. */
async function newCase(w: Awaited<ReturnType<typeof world>>, input: { content?: unknown; documents?: unknown } = {}) {
  const created = await cases.create(w.reviewer, w.org, { content: input.content ?? draft(), documents: input.documents }, ctx);
  if (typeof created === 'string') throw new Error(created);
  return created;
}

const ownerQuery = <R extends pg.QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) => ownerPool.query<R>(text, values);

/** Waits, a bounded time, until `n` mezq_app connections are waiting for a lock. */
async function lockWaits(n: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const { rows } = await ownerQuery<{ n: number }>("select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and usename = 'mezq_app'");
    if ((rows[0]?.n ?? 0) >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`fewer than ${n} connections ever waited`);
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
      documents: [{ role: 'deviation_report', version_id: report.versionId }],
    });
    expect(JSON.stringify(created)).not.toContain(TITLE);
  });

  it('is for writing members only: administration and the auditor are refused', async () => {
    const w = await world();
    expect(await cases.create(w.as(w.ids.admin, 'org_admin'), w.org, { content: draft() }, ctx)).toBe('forbidden');
    expect(await cases.create(w.as(w.ids.auditor, 'auditor'), w.org, { content: draft() }, ctx)).toBe('forbidden');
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
    expect((await cases.caseDetail(w.org, w.ids.reviewer, created.caseId))?.approver).toEqual({ userId: w.ids.approver, displayName: null });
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
      documents_added: [{ role: 'evidence', version_id: evidence.versionId }],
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
    await lockWaits(2);
    await head.end();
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
    expect(await cases.reassign(w.reviewer, w.org, c.caseId, { reviewerUserId: w.ids.other, approverUserId: null, reason: 'Vacaciones' }, ctx)).toBe('done');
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
    const client = await ownerPool.connect();
    try {
      await client.query('begin');
      await client.query('alter table cases.revisions disable trigger revisions_immutable');
      await client.query(`update cases.revisions set content = jsonb_set(content, '{header,title}', '"Cambiado"') where id = $1`, [c.revisionId]);
      await client.query('alter table cases.revisions enable trigger revisions_immutable');
      await client.query('commit');
    } finally {
      client.release();
    }
    await expect(withTenant(app, w.org, w.ids.reviewer, (trx) => revisionSnapshot(trx, w.org, c.revisionId))).rejects.toThrow(CaseIntegrityError);
    await expect(cases.caseDetail(w.org, w.ids.reviewer, c.caseId)).rejects.toThrow(CaseIntegrityError);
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
    expect(await cases.reopen(w.reviewer, w.org, c.caseId, { reason: '  ' }, ctx)).toBe('invalid_reason');
    expect(await cases.reopen(w.reviewer, w.org, c.caseId, { reason: 'Falta un lote' }, ctx)).toBe('done');
    expect(await cases.reopen(w.reviewer, w.org, c.caseId, { reason: 'Otra vez' }, ctx)).toBe('not_submitted');
    expect((await cases.caseDetail(w.org, w.ids.reviewer, c.caseId))?.state).toBe('draft');
    expect(await cases.withdraw(w.reviewer, w.org, c.caseId, { reason: 'Duplicado de DEV-0002' }, ctx)).toBe('done');
    expect(await cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft('x') }, ctx)).toBe('withdrawn');
    expect(await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx)).toBe('withdrawn');
    const events = (await streamEvents(w.org)).filter((e) => e.action === 'cases.case.reopened' || e.action === 'cases.case.withdrawn');
    expect(events.map((e) => [e.action, e.reason, e.new_values])).toEqual([
      ['cases.case.reopened', 'Falta un lote', { state: 'draft' }],
      ['cases.case.withdrawn', 'Duplicado de DEV-0002', { state: 'withdrawn' }],
    ]);
  });
});

describe('assignment', () => {
  it('an approver or the reviewer reassigns, with a reason, to active members of the right roles, never one person in both', async () => {
    const w = await world();
    const c = await newCase(w);
    const gone = randomUUID();
    await addMember(w.org, gone, ['qa_reviewer']);
    await deactivateMember(w.org, gone);
    const reassign = (actor: Actor, reviewerUserId: string, approverUserId: string | null, reason = 'Reparto de carga') =>
      cases.reassign(actor, w.org, c.caseId, { reviewerUserId, approverUserId, reason }, ctx);
    expect(await reassign(w.as(w.ids.other), w.ids.other, null)).toBe('forbidden');
    expect(await reassign(w.as(w.ids.admin, 'org_admin'), w.ids.other, null)).toBe('forbidden');
    expect(await reassign(w.reviewer, w.ids.reviewer, w.ids.approver, '')).toBe('invalid_reason');
    expect(await reassign(w.reviewer, w.ids.approver, w.ids.approver)).toBe('same_person');
    expect(await reassign(w.reviewer, w.ids.reviewer, w.ids.other)).toBe('invalid_approver');
    expect(await reassign(w.reviewer, w.ids.admin, null)).toBe('invalid_reviewer');
    expect(await reassign(w.reviewer, gone, null)).toBe('invalid_reviewer');
    expect(await reassign(w.reviewer, w.ids.reviewer, w.ids.approver)).toBe('done');
    expect(await reassign(w.reviewer, w.ids.reviewer, w.ids.approver)).toBe('unchanged');
    // The approver, who is not the reviewer, hands the case to another reviewer.
    expect(await reassign(w.as(w.ids.approver, 'qa_approver'), w.ids.other, w.ids.approver)).toBe('done');
    const event = (await streamEvents(w.org)).filter((e) => e.action === 'cases.case.assignment.changed').at(-1);
    expect(event).toMatchObject({
      reason: 'Reparto de carga',
      old_values: { reviewer_user_id: w.ids.reviewer, approver_user_id: w.ids.approver },
      new_values: { reviewer_user_id: w.ids.other, approver_user_id: w.ids.approver },
    });
    // The database keeps the segregation even against a direct write.
    await expect(ownerQuery('update cases.cases set approver_user_id = reviewer_user_id where id = $1', [c.caseId])).rejects.toThrow(/check constraint/);
  });

  it("«Mi trabajo» lists the reviewer's open cases; an assignee no longer active shows as nobody", async () => {
    const w = await world();
    const mine = await newCase(w);
    const withdrawn = await newCase(w);
    await cases.withdraw(w.reviewer, w.org, withdrawn.caseId, { reason: 'Duplicado' }, ctx);
    const handed = await newCase(w);
    await cases.reassign(w.reviewer, w.org, handed.caseId, { reviewerUserId: w.ids.other, approverUserId: null, reason: 'Vacaciones' }, ctx);
    const page = await cases.listCases(w.org, w.ids.reviewer, { mine: true });
    expect(page !== 'invalid' && page.items.map((i) => i.id)).toEqual([mine.caseId]);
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
    expect(history?.[0]).toMatchObject({ documentsAdded: [{ role: 'deviation_report', versionId: report.versionId }], documentsRemoved: [] });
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
    const begin = (revisionId: string) => withTenant(app, w.org, null, (trx) => beginEvaluation(trx, w.org, c.caseId, revisionId));
    expect(await begin(c.revisionId)).toBe('not_ready');
    await cases.submit(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId }, ctx);
    expect(await begin(randomUUID())).toBe('stale');
    const snapshot = await begin(c.revisionId);
    expect(snapshot).toMatchObject({ caseId: c.caseId, revisionId: c.revisionId, contentSha256: c.contentSha256, ruleRun: { passed: true } });
    expect(await begin(c.revisionId)).toBe('in_progress');
    expect(await cases.saveRevision(w.reviewer, w.org, c.caseId, { expectedHeadRevisionId: c.revisionId, content: draft(), reason: 'Cambio' }, ctx)).toBe('evaluation_in_progress');
    expect(await cases.reopen(w.reviewer, w.org, c.caseId, { reason: 'Cambio' }, ctx)).toBe('evaluation_in_progress');
    expect(await cases.withdraw(w.reviewer, w.org, c.caseId, { reason: 'Cambio' }, ctx)).toBe('evaluation_in_progress');
    expect((await cases.caseDetail(w.org, w.ids.reviewer, c.caseId))?.evaluationInProgress).toBe(true);
  });
});
