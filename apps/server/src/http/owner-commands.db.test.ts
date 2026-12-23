import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { platformEventsAbout, streamEvents } from '../cores/audit/testing.ts';
import { ownerCommands, SYNC_BAN_JOB } from '../cores/identity/index.ts';
import { accountFailures, liveRecoveryLink, makeOperator, openSessions, setAccountStatus, setFailures, takeLease, userStatus } from '../cores/identity/testing.ts';
import { createOrganizations, hasActiveMemberships } from '../cores/organizations/index.ts';
import { addMember, addOrganization, addPendingInvitation, invitationRow } from '../cores/organizations/testing.ts';
import { queuedJobs, urls } from '../kernel/testing/db.ts';
import { browser, enrolledUser, harness, newUser, ORIGIN } from './auth-testing.ts';

// The platform owner's account commands (IDN-D20), as the pnpm scripts run them, on the local stack.

const h = harness();
const pool = new pg.Pool({ connectionString: urls.admin, max: 4 });
const owner = ownerCommands(pool);
const asOwner = createOrganizations({ pool, operatorPool: pool, publicOrigin: ORIGIN });
afterAll(() => Promise.all([h.end(), pool.end()]));

const eventsOf = async (userId: string, action: string) => (await platformEventsAbout(userId)).filter((e) => e.action === action);

describe('withdrawing the operator role', () => {
  it('ends the access and the sessions at once, recorded with its reason, and leaves the account', async () => {
    const [op, other] = [await enrolledUser(h), await newUser(h)];
    for (const id of [op.id, other.id]) await makeOperator(id);
    expect((await op.browser.call('GET', '/api/ops/organizations')).status).toBe(200);
    expect(await owner.revokeOperator(op.email, '  ', { allowLast: false })).toEqual({ status: 'invalid_reason', userId: null });
    expect(await owner.revokeOperator(` ${op.email.toUpperCase()}`, 'Deja la empresa (lo pide Marta)', { allowLast: false })).toEqual({ status: 'revoked', userId: op.id });
    expect((await op.browser.call('GET', '/api/ops/organizations')).status).toBe(401);
    expect(await h.identity.isOperator(op.id)).toBe(false);
    expect(await eventsOf(op.id, 'identity.operator.revoked')).toMatchObject([
      { actor_role: 'system', object_id: op.id, old_values: { operator: true }, new_values: { operator: false, sessions: 1 }, reason: 'Deja la empresa (lo pide Marta)' },
    ]);
    expect(await owner.revokeOperator(op.email, 'Otra vez', { allowLast: false })).toEqual({ status: 'not_operator', userId: op.id });
    expect(await owner.revokeOperator('nadie@example.test', 'x', { allowLast: false })).toEqual({ status: 'not_found', userId: null });
    expect((await browser(h.app).call('POST', '/api/auth/login', { email: op.email, password: op.password })).body?.state).toBe('mfa_verify');
  });
});

describe('deactivating an account', () => {
  it('ends its sessions, its links and its sign-ins, bans it in Auth through the job, and needs the operator role withdrawn first', async () => {
    const user = await enrolledUser(h);
    const link = await liveRecoveryLink(user.id);
    await makeOperator(user.id);
    expect((await owner.deactivateAccount(user.email, 'x')).status).toBe('operator');
    expect(await userStatus(user.id)).toBe('active');
    await owner.revokeOperator(user.email, 'x', { allowLast: true });
    expect(await owner.deactivateAccount(user.email, 'Cuenta comprometida')).toEqual({ status: 'deactivated', userId: user.id });
    expect(await openSessions(user.id)).toEqual([]);
    expect(await browser(h.app).call('POST', '/api/auth/login', { email: user.email, password: user.password })).toMatchObject({ status: 401, body: { error: 'invalid_credentials' } });
    expect((await browser(h.app).call('POST', '/api/auth/recovery/confirm', { token: link, password: 'la contraseña nueva y larga' })).status).toBe(400);
    expect(await eventsOf(user.id, 'identity.account.deactivated')).toMatchObject([{ actor_role: 'system', old_values: { status: 'active' }, new_values: { status: 'deactivated', sessions: 0 }, reason: 'Cuenta comprometida' }]);
    expect(await queuedJobs(SYNC_BAN_JOB, user.id)).toHaveLength(1);
    expect((await owner.deactivateAccount(user.email, 'Otra vez')).status).toBe('already_deactivated');
  });

  it('is followed by revoking the pending invitations that account sent, each on its organization’s trail', async () => {
    const [org, sender, someone] = [await addOrganization(), await newUser(h), randomUUID()];
    const mine = await addPendingInvitation(org, `t-${randomUUID()}@example.test`, ['org_admin'], sender.id);
    const theirs = await addPendingInvitation(org, `t-${randomUUID()}@example.test`, ['qa_reviewer'], someone);
    expect(await asOwner.revokeInvitationsOf(sender.id)).toBe(1);
    expect([(await invitationRow(mine)).status, (await invitationRow(theirs)).status]).toEqual(['revoked', 'pending']);
    expect(await streamEvents(org)).toMatchObject([{ action: 'organizations.invitation.revoked', actor_role: 'system', object_id: mine, new_values: { status: 'revoked', cause: 'issuer_removed' } }]);
    // Again, as after a cut run: nothing is left.
    expect(await asOwner.revokeInvitationsOf(sender.id)).toBe(0);
  });
});

describe('unlocking an account that nobody can unlock from the application', () => {
  const unlock = (email: string) => owner.unlockAccount(email, 'Llamada verificada por Marta', { isMember: hasActiveMemberships });

  it('works for a locked operator or a person without an organization, recorded; a member is their organization’s or the operator’s', async () => {
    const user = await newUser(h);
    expect((await unlock(user.email)).status).toBe('not_locked');
    await setAccountStatus(user.id, 'locked');
    await setFailures(user.email, 5);
    await takeLease(user.id);
    expect((await unlock(user.email)).status).toBe('busy');
    await takeLease(user.id, true);
    expect(await unlock(user.email)).toEqual({ status: 'unlocked', userId: user.id });
    expect([await userStatus(user.id), await accountFailures(user.email)]).toEqual(['active', 0]);
    expect(await eventsOf(user.id, 'identity.account.unlocked')).toMatchObject([{ actor_role: 'system', reason: 'Llamada verificada por Marta', old_values: { status: 'locked' }, new_values: { status: 'active' } }]);
    expect(await queuedJobs(SYNC_BAN_JOB, user.id)).toHaveLength(1);

    const member = await newUser(h);
    await addMember(await addOrganization(), member.id, ['qa_reviewer']);
    await setAccountStatus(member.id, 'locked');
    expect((await unlock(member.email)).status).toBe('member');
    expect(await userStatus(member.id)).toBe('locked');
  });
});

it('none of them can run with the application’s role', async () => {
  const user = await newUser(h);
  const app = new pg.Pool({ connectionString: urls.app, max: 1 });
  try {
    await expect(ownerCommands(app).revokeOperator(user.email, 'x', { allowLast: true })).rejects.toMatchObject({ code: '42501' });
  } finally {
    await app.end();
  }
});
