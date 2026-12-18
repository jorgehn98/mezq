import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { platformEventsAbout, streamEvents } from '../cores/audit/testing.ts';
import { pendingEventsOf, takeLease, userStatus } from '../cores/identity/testing.ts';
import { urls } from '../kernel/testing/db.ts';
import { browser, harness } from './auth-testing.ts';
import { inviteMember, lockAccount, operator, organizationWithAdmin } from './org-testing.ts';

// An organization administrator's unlock (ORG-D6, IDN-D10, IDN-D13), over HTTP on the local stack.

const h = harness();
afterAll(() => h.end());
const op = operator(h);

/** An organization with its administrator and a member whose account is locked. */
async function lockedMember() {
  const org = await organizationWithAdmin(h, await op);
  const member = await inviteMember(h, org.admin, org.slug, ['qa_reviewer'], 'Bruno Bloqueado');
  await lockAccount(h, member);
  expect(await userStatus(member.id)).toBe('locked');
  return { ...org, member };
}

/** Whether a row can be locked at once as the owner, that is, whether no transaction holds it. */
async function free(table: 'organizations.organizations' | 'identity.users', id: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: urls.admin });
  await client.connect();
  try {
    await client.query('begin');
    await client.query(`select id from ${table} where id = $1 for update nowait`, [id]);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === '55P03') return false;
    throw error;
  } finally {
    await client.query('rollback').catch(() => undefined);
    await client.end();
  }
}

describe("an administrator's unlock", () => {
  it('unlocks the account and records the organization’s event in one transaction: when the event fails, the account stays locked', async () => {
    const { id, admin, member } = await lockedMember();
    const actor = { userId: admin.id, name: 'Admin Prueba', email: admin.email, role: 'org_admin' };
    // An address the audit trail refuses makes the organization's event fail after the unlock.
    const ctx = { ip: 'not-an-ip', requestId: null };
    // The lock queued identity.sync_ban, which holds the account's lease while a worker of any test
    // runs it: meanwhile the unlock answers busy (IDN-D12), as unlockMember in org-testing.ts handles.
    const attempt = () => h.organizations.unlockMember(actor, id, member.id, 'Verificado', ctx, (trx) => h.identity.unlockAccountIn(trx, actor, member.id, 'Verificado', ctx));
    let outcome = attempt();
    for (let tries = 0; tries < 50 && (await outcome.catch(() => undefined)) === 'busy'; tries++) {
      await new Promise((r) => setTimeout(r, 200));
      outcome = attempt();
    }
    await expect(outcome).rejects.toMatchObject({ code: 'audit_invalid_event' });
    expect(await userStatus(member.id)).toBe('locked');
    expect((await streamEvents(id)).map((e) => e.action)).not.toContain('organizations.membership.account_unlocked');
  }, 60_000);

  it('holds no organization or account row while Auth lifts the ban, and records the platform event through a job', async () => {
    // liftBan is best effort: when a worker of another test file has already taken the sync_ban this
    // unlock queued, it holds the account's lease and Auth is reached only by that job, not here.
    // Then nothing was observed, and the unlock runs again on a new member.
    let unlockedMember: Awaited<ReturnType<typeof lockedMember>> | undefined;
    for (let round = 0; round < 5 && !unlockedMember; round++) {
      const candidate = await lockedMember();
      const seen: { organization: boolean; account: boolean }[] = [];
      const watching = harness({
        fault: async (path) => {
          if (path === `/auth/v1/admin/users/${candidate.member.id}`) seen.push({ organization: await free('organizations.organizations', candidate.id), account: await free('identity.users', candidate.member.id) });
          return undefined;
        },
      });
      try {
        const b = browser(watching.app);
        b.cookie = candidate.admin.browser.cookie;
        const unlock = () => b.call('POST', `/api/orgs/${candidate.slug}/members/${candidate.member.id}/unlock`, { reason: 'Llamada verificada' });
        let answer = await unlock();
        // The lock queued identity.sync_ban; while a worker runs it the account answers 409.
        for (let tries = 0; answer.status === 409 && tries < 50; tries++) {
          await new Promise((r) => setTimeout(r, 200));
          answer = await unlock();
        }
        expect(answer).toMatchObject({ status: 200, body: { status: 'done' } });
        expect(seen.every((s) => s.organization && s.account)).toBe(true);
        if (seen.length > 0) unlockedMember = candidate;
      } finally {
        await watching.end();
      }
    }
    if (!unlockedMember) throw new Error('Auth was never reached by the unlock itself');
    const { id, admin, member } = unlockedMember;
    const unlocked = await h.runJobs(async () => {
      for (let tries = 0; tries < 200; tries++) {
        const events = (await platformEventsAbout(member.id)).filter((e) => e.action === 'identity.account.unlocked');
        if (events.length > 0) return events;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('no platform event');
    });
    expect(unlocked).toHaveLength(1);
    // Recorded and gone: the actor's email, address and reason stay in the audit trail only.
    expect(await pendingEventsOf(admin.id)).toBe(0);
    expect(unlocked[0]).toMatchObject({
      actor_user_id: admin.id,
      actor_role: 'org_admin',
      reason: 'Llamada verificada',
      old_values: { status: 'locked' },
      new_values: { status: 'active' },
    });
    expect((await streamEvents(id)).filter((e) => e.action === 'organizations.membership.account_unlocked')).toHaveLength(1);
  }, 60_000);

  it('answers 409 and changes nothing while another operation holds the account', async () => {
    const { id, slug, admin, member } = await lockedMember();
    await takeLease(member.id);
    expect(await admin.browser.call('POST', `/api/orgs/${slug}/members/${member.id}/unlock`, { reason: 'Verificado' })).toMatchObject({ status: 409, body: { error: 'conflict' } });
    expect(await userStatus(member.id)).toBe('locked');
    expect((await streamEvents(id)).map((e) => e.action)).not.toContain('organizations.membership.account_unlocked');
  }, 60_000);
});