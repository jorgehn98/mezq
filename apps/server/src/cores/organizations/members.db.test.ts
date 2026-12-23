import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import type { DB as OrganizationsDB } from '../../kernel/db/types/organizations.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { urls } from '../../kernel/testing/db.ts';
import { defineAction, record } from '../audit/index.ts';
import { activeMemberRoles, createOrganizations } from './index.ts';
import { addMember, addOrganization, deactivateMember } from './testing.ts';

// activeMemberRoles, the channel cases validates its actors and assignees with (CAS-D8), and the
// snapshot a case's trail is read in (CAS-D10).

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

describe('auditPageAbout', () => {
  it('reads the objects, the total and the page in one snapshot: what is recorded meanwhile is in all of them or in none', async () => {
    const org = await addOrganization();
    const user = randomUUID();
    const organizations = createOrganizations({ pool, publicOrigin: 'https://mezq.test' } as never);
    const made = defineAction('tests.thing.made', { reason: 'optional' });
    const add = (type: string, id: string) =>
      withTenant(app, org, user, (trx) => record(trx, { organizationId: org, actor: { userId: user, name: 'Ana', email: null, role: 'qa_reviewer' }, action: made, object: { type, id }, oldValues: null, newValues: null, reason: null, requestId: null, ip: null }));
    await add('case', 'c1');
    const evaluations: string[] = [];
    const read = (meanwhile: () => Promise<void>) =>
      organizations.auditPageAbout(
        org,
        user,
        async (trx) => {
          await activeMemberRoles(trx, org, user);
          const objects = [{ type: 'case', id: 'c1' }, ...evaluations.map((id) => ({ type: 'evaluation', id }))];
          await meanwhile();
          return objects;
        },
        { limit: 50 },
      );
    // Once its evaluations are read, one is asked for and then the case is reassigned: the later event
    // never comes without the earlier one.
    const first = await read(async () => {
      evaluations.push('e1');
      await add('evaluation', 'e1');
      await add('case', 'c1');
    });
    if (typeof first === 'string') throw new Error(first);
    expect([first.total, first.items.map((e) => e.object.type)]).toEqual([1, ['case']]);
    const second = await read(() => Promise.resolve());
    if (typeof second === 'string') throw new Error(second);
    expect([second.total, second.items.map((e) => e.object.type)]).toEqual([3, ['case', 'evaluation', 'case']]);
    expect(await organizations.auditPageAbout(org, user, () => Promise.resolve(undefined), {})).toBe('not_found');
  });
});
