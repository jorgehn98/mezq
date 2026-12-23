import { randomUUID } from 'node:crypto';
import type { CaseTransitionRequest, ReassignCaseRequest } from '@mezq/contracts/cases';
import pg from 'pg';
import { urls } from '../../kernel/testing/db.ts';
import type { Cases } from './cases.ts';

/** The case as a page loading it now shows it. */
async function shown(cases: Pick<Cases, 'caseDetail'>, organizationId: string, caseId: string) {
  const detail = await cases.caseDetail(organizationId, randomUUID(), caseId);
  if (!detail) throw new Error('no such case');
  return detail;
}

/** What a page showing the case now sends to reopen or withdraw it. */
export async function transition(cases: Pick<Cases, 'caseDetail'>, organizationId: string, caseId: string, reason: string): Promise<CaseTransitionRequest> {
  const { head, state } = await shown(cases, organizationId, caseId);
  return { expectedHeadRevisionId: head.id, expectedState: state, reason };
}

/** What a page showing the case now sends to assign these two, each with who it shows. */
export async function assignment(cases: Pick<Cases, 'caseDetail'>, organizationId: string, caseId: string, reviewerUserId: string, approverUserId: string | null, reason: string): Promise<ReassignCaseRequest> {
  const { reviewer, approver } = await shown(cases, organizationId, caseId);
  return { reviewer: { expected: reviewer?.userId ?? null, userId: reviewerUserId }, approver: { expected: approver?.userId ?? null, userId: approverUserId }, reason };
}

/** Changes a stored revision or rule run by its id, behind its trigger, as a tampering or a bad restore would. */
export async function tamperCase(table: 'revisions' | 'rule_runs', id: string, set: string): Promise<void> {
  const client = new pg.Client({ connectionString: urls.admin });
  await client.connect();
  try {
    await client.query('begin');
    await client.query(`alter table cases.${table} disable trigger user`);
    const changed = await client.query(`update cases.${table} set ${set} where id = $1`, [id]);
    if (changed.rowCount !== 1) throw new Error(`no ${table} row to change`);
    await client.query(`alter table cases.${table} enable trigger user`);
    await client.query('commit');
  } finally {
    await client.end();
  }
}

/**
 * Test support of the cases core for the tests of the cores above it: holds a case's row locked, as
 * a concurrent command would, until `end()` commits; with `approverUserId`, the holding transaction
 * also assigns that approver, as a reassignment would but without its checks (CAS-D8), so a test can
 * also put the case in a state the commands never allow. `pid` is the holding backend, to wait for
 * the transactions it blocks.
 */
export async function holdCase(caseId: string, change: { approverUserId?: string } = {}): Promise<{ pid: number; end: () => Promise<void> }> {
  const client = new pg.Client({ connectionString: urls.admin });
  await client.connect();
  try {
    const pid = (await client.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]?.pid as number;
    await client.query('begin');
    await client.query('select id from cases.cases where id = $1 for update', [caseId]);
    if (change.approverUserId !== undefined) await client.query('update cases.cases set approver_user_id = $2 where id = $1', [caseId, change.approverUserId]);
    return {
      pid,
      async end() {
        await client.query('commit');
        await client.end();
      },
    };
  } catch (error) {
    await client.end();
    throw error;
  }
}