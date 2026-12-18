import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import type { DB as OrganizationsDB } from '../../kernel/db/types/organizations.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { urls } from '../../kernel/testing/db.ts';
import { activeMemberRoles } from './index.ts';
import { addMember, addOrganization, deactivateMember } from './testing.ts';

// activeMemberRoles, the channel cases validates its actors and assignees with (CAS-D8).

const pool = new pg.Pool({ connectionString: urls.app, max: 2 });
const app = schemaDb<OrganizationsDB>(pool, 'organizations');
afterAll(() => pool.end());

describe('activeMemberRoles', () => {
  it("gives an active member's roles, and null for a deactivated one, a stranger and a member of another organization", async () => {
    const [org, other] = [await addOrganization(), await addOrganization()];
    const [member, gone, elsewhere] = [randomUUID(), randomUUID(), randomUUID()];
    await addMember(org, member, ['qa_reviewer', 'qa_approver']);
    await addMember(org, gone, ['qa_reviewer']);
    await deactivateMember(org, gone);
    await addMember(other, elsewhere, ['qa_approver']);
    const roles = await withTenant(app, org, member, async (trx) => ({
      member: await activeMemberRoles(trx, org, member),
      gone: await activeMemberRoles(trx, org, gone),
      stranger: await activeMemberRoles(trx, org, randomUUID()),
      elsewhere: await activeMemberRoles(trx, org, elsewhere),
    }));
    expect(roles).toEqual({ member: ['qa_approver', 'qa_reviewer'], gone: null, stranger: null, elsewhere: null });
  });
});
