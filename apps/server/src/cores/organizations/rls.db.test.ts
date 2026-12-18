import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import type { DB as OrganizationsDB } from '../../kernel/db/types/organizations.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withTenant, withUser } from '../../kernel/tenant.ts';
import { urls } from '../../kernel/testing/db.ts';
import { organizationName } from './index.ts';

// Row level security of the organizations tables, straight on Postgres as mezq_app (ORG-D4).

const appPool = new pg.Pool({ connectionString: urls.app, max: 2 });
const ownerPool = new pg.Pool({ connectionString: urls.admin, max: 1 });
const app = schemaDb<OrganizationsDB>(appPool, 'organizations');
const owner = schemaDb<OrganizationsDB>(ownerPool, 'organizations');
afterAll(() => Promise.all([appPool.end(), ownerPool.end()]));

/** Two active organizations and one user who is an active member of both. */
async function memberOfTwo() {
  const [a, b, user] = [randomUUID(), randomUUID(), randomUUID()];
  for (const id of [a, b]) {
    await owner.insertInto('organizations').values({ id, slug: `rls-${id.slice(0, 8)}`, name: `RLS ${id.slice(0, 8)}`, default_locale: 'es', status: 'active' }).execute();
    await owner.insertInto('memberships').values({ id: randomUUID(), organization_id: id, user_id: user, roles: ['qa_reviewer'] }).execute();
    await owner.insertInto('membership_periods').values({ organization_id: id, user_id: user, started_at: new Date() }).execute();
  }
  return { a, b, user };
}

describe('organizations row level security', () => {
  it('shows a member of two organizations only the one in scope, even to a query without a filter', async () => {
    const { a, b, user } = await memberOfTwo();
    const inA = await withTenant(app, a, user, async (trx) => ({
      organizations: (await trx.selectFrom('organizations').select('id').execute()).map((r) => r.id),
      memberships: (await trx.selectFrom('memberships').select('organization_id').where('user_id', '=', user).execute()).map((r) => r.organization_id),
      periods: (await trx.selectFrom('membership_periods').select('organization_id').where('user_id', '=', user).execute()).map((r) => r.organization_id),
    }));
    expect(inA).toEqual({ organizations: [a], memberships: [a], periods: [a] });
    // Before an organization is chosen, the user sees their own memberships in both.
    const mine = await withUser(app, user, async (trx) => ({
      organizations: (await trx.selectFrom('organizations').select('id').execute()).map((r) => r.id).sort(),
      memberships: (await trx.selectFrom('memberships').select('organization_id').execute()).map((r) => r.organization_id).sort(),
      periods: (await trx.selectFrom('membership_periods').select('organization_id').execute()).map((r) => r.organization_id).sort(),
    }));
    expect(mine).toEqual({ organizations: [a, b].sort(), memberships: [a, b].sort(), periods: [a, b].sort() });
  });

  it('organizationName gives the name of the organization in scope only (ORG-D10)', async () => {
    const { a, b, user } = await memberOfTwo();
    expect(await withTenant(app, a, user, (trx) => organizationName(trx, a))).toBe(`RLS ${a.slice(0, 8)}`);
    expect(await withTenant(app, a, user, (trx) => organizationName(trx, b))).toBeUndefined();
  });
});
