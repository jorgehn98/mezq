import { randomUUID } from 'node:crypto';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { SYNTHETIC_CASES } from '../cores/cases/rules/fixtures.ts';
import { createCases, reviewAccess } from '../cores/cases/index.ts';
import { addAccount, holdAccountStatus } from '../cores/identity/testing.ts';
import { assigneeRoles, rolesToAct } from '../cores/organizations/index.ts';
import { addMember, addOrganization, holdMembershipEnd, holdOrganization } from '../cores/organizations/testing.ts';
import { withTenant } from '../kernel/tenant.ts';
import { blockedBy, urls } from '../kernel/testing/db.ts';

// A suspension or a deactivation in course while a QA command that its request already let through runs
// (ORG-D2, CAS-D8): the command waits for it and reads its outcome.

const pool = new pg.Pool({ connectionString: urls.app, max: 4 });
const app = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) });
const cases = createCases({ pool });
afterAll(() => pool.end());

const ctx = { ip: null, requestId: null };
const content = SYNTHETIC_CASES[0]?.input.content as Parameters<typeof cases.create>[2]['content'];

async function member(roles = ['qa_reviewer']) {
  const [org, id] = [await addOrganization(), randomUUID()];
  await addAccount(id);
  await addMember(org, id, roles);
  return { org, actor: { userId: id, name: 'Rita', email: 'rita@example.test' } };
}

describe('a QA command under way when the organization is suspended', () => {
  it('is refused, and works again once it is active', async () => {
    const { org, actor } = await member();
    const held = await holdOrganization(org, { status: 'suspended' });
    const creating = cases.create(actor, org, { content, documents: [] }, ctx);
    await blockedBy(held.pid);
    await held.end();
    expect(await creating).toBe('forbidden');
    await (await holdOrganization(org, { status: 'active' })).end();
    const created = await cases.create(actor, org, { content, documents: [] }, ctx);
    if (typeof created === 'string') throw new Error(created);
    // The check of every step of a QA review, signatures included, is the same one.
    const access = () => withTenant(app, org, actor.userId, (trx) => reviewAccess(trx, org, created.caseId, actor.userId, { lock: true }));
    expect(await access()).toMatchObject({ editsAs: 'qa_reviewer', roles: ['qa_reviewer'] });
    await (await holdOrganization(org, { status: 'suspended' })).end();
    expect(await access()).toMatchObject({ editsAs: null, roles: [] });
  });

  it('is refused too when it is the person who is deactivated', async () => {
    const { org, actor } = await member();
    const held = await holdMembershipEnd(org, actor.userId);
    const creating = cases.create(actor, org, { content, documents: [] }, ctx);
    await blockedBy(held.pid);
    await held.end();
    expect(await creating).toBe('forbidden');
  });
});

describe('who may act for an organization (rolesToAct)', () => {
  const roles = (org: string, userId: string, hold: boolean) => withTenant(app, org, userId, (trx) => rolesToAct(trx, org, userId, { hold }));

  it('nobody in a suspended organization, asked with the locks or without', async () => {
    const { org, actor } = await member(['qa_approver']);
    expect(await roles(org, actor.userId, true)).toEqual(['qa_approver']);
    await (await holdOrganization(org, { status: 'suspended' })).end();
    expect([await roles(org, actor.userId, true), await roles(org, actor.userId, false)]).toEqual([null, null]);
  });

  it('lets the QA team work while the organization waits for an administrator, as the routes do', async () => {
    const { org, actor } = await member();
    await (await holdOrganization(org, { status: 'pending_admin' })).end();
    expect(await roles(org, actor.userId, true)).toEqual(['qa_reviewer']);
  });

  it.each(['locked', 'deactivated'] as const)('nobody whose account is %s, also when that was in course; a locked one keeps what is assigned to them', async (status) => {
    const { org, actor } = await member();
    const held = await holdAccountStatus(actor.userId, status);
    const asked = roles(org, actor.userId, true);
    await blockedBy(held.pid);
    await held.end();
    expect(await asked).toBeNull();
    expect(await withTenant(app, org, actor.userId, (trx) => assigneeRoles(trx, org, actor.userId))).toEqual(status === 'locked' ? ['qa_reviewer'] : null);
  });
});