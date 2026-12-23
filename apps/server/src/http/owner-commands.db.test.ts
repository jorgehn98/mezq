import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { platformEventsAbout, streamEvents } from '../cores/audit/testing.ts';
import { ownerCommands, SYNC_BAN_JOB } from '../cores/identity/index.ts';
import { accountFailures, accountIsFree, holdAccount, holdAccountStatus, holdOperatorEnd, liveRecoveryLink, makeOperator, openSessions, operatorActor, setAccountStatus, setFailures, takeLease, userStatus } from '../cores/identity/testing.ts';
import { createOrganizations, hasActiveMemberships, lastAdministratorOf } from '../cores/organizations/index.ts';
import { addMember, addOrganization, addPendingInvitation, holdOrganization, invitationRow, liveInvitationLink, organizationState } from '../cores/organizations/testing.ts';
import { blockedBy, queuedJobs, urls } from '../kernel/testing/db.ts';
import { browser, enrolledUser, harness, newUser, ORIGIN } from './auth-testing.ts';

// The platform owner's account commands (IDN-D20), as the pnpm scripts run them, on the local stack.

const h = harness({ aiBudgetMicroUsd: 1_000_000 });
const pool = new pg.Pool({ connectionString: urls.admin, max: 4 });
const owner = ownerCommands(pool);
const asOwner = createOrganizations({ pool, operatorPool: pool, publicOrigin: ORIGIN });
afterAll(() => Promise.all([h.end(), pool.end()]));

const ctx = { ip: null, requestId: null };
const deactivate = (email: string, reason: string, allowLastAdmin = false) => owner.deactivateAccount(email, reason, { lastAdministratorOf, allowLastAdmin });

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
    expect((await deactivate(user.email, 'x')).status).toBe('operator');
    expect(await userStatus(user.id)).toBe('active');
    await owner.revokeOperator(user.email, 'x', { allowLast: true });
    expect(await deactivate(user.email, 'Cuenta comprometida')).toEqual({ status: 'deactivated', userId: user.id, organizations: [] });
    expect(await openSessions(user.id)).toEqual([]);
    expect(await browser(h.app).call('POST', '/api/auth/login', { email: user.email, password: user.password })).toMatchObject({ status: 401, body: { error: 'invalid_credentials' } });
    expect((await browser(h.app).call('POST', '/api/auth/recovery/confirm', { token: link, password: 'la contraseña nueva y larga' })).status).toBe(400);
    expect(await eventsOf(user.id, 'identity.account.deactivated')).toMatchObject([{ actor_role: 'system', old_values: { status: 'active' }, new_values: { status: 'deactivated', sessions: 0 }, reason: 'Cuenta comprometida' }]);
    expect(await queuedJobs(SYNC_BAN_JOB, user.id)).toHaveLength(1);
    expect((await deactivate(user.email, 'Otra vez')).status).toBe('already_deactivated');
  });

  it('is followed by revoking the pending invitations it sent, each on its organization’s trail; those of someone who may still invite stay', async () => {
    const [org, sender] = [await addOrganization(), await newUser(h)];
    await addMember(org, sender.id, ['org_admin']);
    await addMember(org, (await newUser(h)).id, ['org_admin']);
    const mine = await addPendingInvitation(org, `t-${randomUUID()}@example.test`, ['org_admin'], sender.id);
    const theirs = await addPendingInvitation(org, `t-${randomUUID()}@example.test`, ['qa_reviewer'], randomUUID());
    expect(await asOwner.settleDeparture(sender.id)).toEqual({ invitationsRevoked: 0, awaitingAdmin: [] });
    expect((await invitationRow(mine)).status).toBe('pending');
    expect((await deactivate(sender.email, 'Baja')).status).toBe('deactivated');
    expect(await asOwner.settleDeparture(sender.id)).toEqual({ invitationsRevoked: 1, awaitingAdmin: [] });
    expect([(await invitationRow(mine)).status, (await invitationRow(theirs)).status]).toEqual(['revoked', 'pending']);
    expect(await streamEvents(org)).toMatchObject([{ action: 'organizations.invitation.revoked', actor_role: 'system', object_id: mine, new_values: { status: 'revoked', cause: 'issuer_removed' } }]);
    // Again, as after a cut run: nothing is left.
    expect(await asOwner.settleDeparture(sender.id)).toEqual({ invitationsRevoked: 0, awaitingAdmin: [] });
  });

  it('refuses the last administrator who can sign in, a locked one not counting, unless told to: with nobody left the organization waits for another', async () => {
    const [org, admin, locked] = [await addOrganization(), await newUser(h), await newUser(h)];
    await addMember(org, admin.id, ['org_admin']);
    await addMember(org, locked.id, ['org_admin']);
    await setAccountStatus(locked.id, 'locked');
    expect(await deactivate(admin.email, 'Baja')).toEqual({ status: 'last_admin', userId: admin.id, organizations: [org] });
    expect(await userStatus(admin.id)).toBe('active');
    expect(await deactivate(admin.email, 'Baja', true)).toEqual({ status: 'deactivated', userId: admin.id, organizations: [org] });
    // The locked one can still be unlocked: the organization keeps its administration.
    expect(await asOwner.settleDeparture(admin.id)).toEqual({ invitationsRevoked: 0, awaitingAdmin: [] });
    expect((await organizationState(org)).status).toBe('active');
    expect((await deactivate(locked.email, 'Baja', true)).status).toBe('deactivated');
    expect(await asOwner.settleDeparture(locked.id)).toEqual({ invitationsRevoked: 0, awaitingAdmin: [org] });
    expect((await organizationState(org)).status).toBe('pending_admin');
    expect(await streamEvents(org)).toMatchObject([{ action: 'organizations.organization.administration_lost', actor_role: 'system', new_values: { status: 'pending_admin', user_id: locked.id } }]);
    // The operator can invite another; a suspension and its end lead there too.
    const op = await enrolledUser(h);
    await makeOperator(op.id);
    expect((await op.browser.call('POST', `/api/ops/organizations/${org}/invitations`, { displayName: 'Relevo', email: `t-${randomUUID()}@example.test` })).status).toBe(201);
    for (const [what, status] of [['suspend', 'suspended'], ['reactivate', 'pending_admin']] as const) {
      expect((await op.browser.call('POST', `/api/ops/organizations/${org}/${what}`, { reason: 'x' })).status).toBe(200);
      expect((await organizationState(org)).status).toBe(status);
    }
  }, 30_000);

  it('waits for a change of roles in course, and is waited for by the next: two administrators never both go', async () => {
    const [org, a, b] = [await addOrganization(), await newUser(h), await newUser(h)];
    for (const who of [a, b]) await addMember(org, who.id, ['org_admin']);
    // b's administration is being withdrawn: a is then the last one.
    const held = await holdOrganization(org, { userId: b.id, roles: ['auditor'] });
    const deactivating = deactivate(a.email, 'Baja');
    await blockedBy(held.pid);
    await held.end();
    expect((await deactivating).status).toBe('last_admin');
    // The other order: a's account goes while b, an administrator again, withdraws themself.
    await (await holdOrganization(org, { userId: b.id, roles: ['org_admin'] })).end();
    const going = await holdAccountStatus(a.id, 'deactivated');
    const asB = { userId: b.id, name: 'B', email: b.email, role: 'org_admin' };
    const leaving = h.organizations.changeRoles(asB, org, b.id, { roles: ['auditor'], reason: 'x' }, ctx);
    await blockedBy(going.pid);
    await going.end();
    expect(await leaving).toBe('last_admin');
  }, 30_000);
});

describe('an invitation whose sender loses the right to invite (ORG-D5)', () => {
  /** An organization waiting for its administrator, an operator, and an invitation of theirs as its mail leaves it. */
  async function waiting() {
    const org = await addOrganization();
    await (await holdOrganization(org, { status: 'pending_admin' })).end();
    const [op, invitee] = [await newUser(h), await newUser(h)];
    await makeOperator(op.id);
    const id = await addPendingInvitation(org, invitee.email, ['org_admin'], op.id);
    const token = await liveInvitationLink(id);
    const accept = () => h.organizations.acceptInvitation(token, { id: invitee.id, email: invitee.email, displayName: 'I' }, ctx);
    return { org, op, id, token, accept };
  }

  it('is accepted by nobody from that moment, before any clean-up, nor while the withdrawal is in course', async () => {
    const w = await waiting();
    const held = await holdOperatorEnd(w.op.id);
    const accepting = w.accept();
    await blockedBy(held.pid);
    await held.end();
    expect(await accepting).toBe('invalid_invitation');
    expect(await h.organizations.inspectInvitation(w.token)).toBeUndefined();
    expect((await invitationRow(w.id)).status).toBe('pending');
    // Of an operator who still is one, it opens the organization.
    expect(typeof (await (await waiting()).accept())).toBe('object');
  }, 30_000);

  it('is not made nor sent again by a request already let through, whichever goes first, that or the clean-up', async () => {
    const w = await waiting();
    const actor = { userId: w.op.id, name: 'Olga', email: w.op.email, role: 'operator' };
    const held = await holdOrganization(w.org, { status: 'pending_admin' });
    const inviting = h.organizations.invite(actor, w.org, { displayName: 'Persona', email: `t-${randomUUID()}@example.test`, roles: ['org_admin'] }, ctx);
    const resending = h.organizations.resendInvitation(actor, w.org, w.id, ctx);
    await blockedBy(held.pid, 2);
    await owner.revokeOperator(w.op.email, 'x', { allowLast: true });
    const settling = asOwner.settleDeparture(w.op.id);
    await held.end();
    expect(await Promise.all([inviting, resending])).toEqual(['forbidden', 'forbidden']);
    expect(await settling).toEqual({ invitationsRevoked: 1, awaitingAdmin: [] });
  }, 30_000);

  it('of an administrator whose account is deactivated opens nothing, though their membership stays', async () => {
    const [org, admin, invitee] = [await addOrganization(), await newUser(h), await newUser(h)];
    await addMember(org, admin.id, ['org_admin']);
    const token = await liveInvitationLink(await addPendingInvitation(org, invitee.email, ['qa_reviewer'], admin.id));
    expect((await deactivate(admin.email, 'x', true)).status).toBe('deactivated');
    expect(await h.organizations.acceptInvitation(token, { id: invitee.id, email: invitee.email, displayName: 'I' }, ctx)).toBe('invalid_invitation');
  });
});

describe('the operator’s other commands when the role goes meanwhile (IDN-D10)', () => {
  it('change nothing: they wait for the withdrawal and are refused', async () => {
    const [op, target, org] = [await enrolledUser(h), await newUser(h), await addOrganization()];
    await makeOperator(op.id);
    const actor = { userId: op.id, name: 'Olga', email: op.email, role: 'operator' };
    await setAccountStatus(target.id, 'locked');
    const held = await holdOperatorEnd(op.id);
    const commands = [
      h.identity.unlockAccount(actor, target.id, 'x', ctx),
      h.identity.renameAccount(actor, target.id, 'Otro nombre', 'x', ctx),
      h.organizations.setOrganizationStatus(actor, org, 'suspended', 'x', ctx),
      h.organizations.createOrganization(actor, { slug: `t-${randomUUID().slice(0, 8)}`, name: 'X', defaultLocale: 'es' }, ctx),
    ];
    const budget = op.browser.call('POST', `/api/ops/organizations/${org}/ai-budget`, { monthlyLimitUsd: '10', reason: 'x' });
    await blockedBy(held.pid, commands.length + 1);
    await held.end();
    expect(await budget).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    expect(await Promise.all(commands)).toEqual(Array(commands.length).fill('forbidden'));
    expect(await h.identity.resetMfa(actor, target.id, 'x', ctx)).toBe('forbidden');
    expect([await userStatus(target.id), (await organizationState(org)).status]).toEqual(['locked', 'active']);
  }, 30_000);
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

describe('two operators who act on each other at once (IDN-D13)', () => {
  it('lock both accounts in one order, so neither waits in a circle', async () => {
    // The operator's id sorts first: their account is the one to take first, whoever the command is about.
    const actor = await operatorActor(`00000000-0000-4000-8000-${randomUUID().slice(-12)}`);
    const target = await enrolledUser(h);
    for (const command of [() => h.identity.renameAccount(actor, target.id, 'Otro Nombre', 'x', ctx), () => h.identity.resetMfa(actor, target.id, 'x', ctx)]) {
      const held = await holdAccount(actor.userId);
      const running = command();
      await blockedBy(held.pid);
      // It holds nothing of the other's while it waits for the first.
      expect(await accountIsFree(target.id)).toBe(true);
      await held.end();
      expect(['done', 'reset']).toContain(await running);
    }
  }, 30_000);
});

describe('the commands as the owner runs them (scripts/ops-account.mjs)', () => {
  const run = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ['scripts/ops-account.mjs', ...args, '--reason', 'Prueba', '--local'], { cwd: fileURLToPath(new URL('../../../..', import.meta.url)), encoding: 'utf8', timeout: 30_000 });
    return { status, said: `${stdout}${stderr}` };
  };

  it('refuse to withdraw a role someone does not have, and touch nothing of theirs', async () => {
    const [org, admin] = [await addOrganization(), await newUser(h)];
    await addMember(org, admin.id, ['org_admin']);
    const sent = await addPendingInvitation(org, `t-${randomUUID()}@example.test`, ['qa_reviewer'], admin.id);
    const { status, said } = run('revoke-operator', '--email', admin.email);
    expect(status).toBe(2);
    expect(said).toContain('refused (not_operator)');
    expect(said).not.toContain(admin.email);
    expect((await invitationRow(sent)).status).toBe('pending');
    expect(await streamEvents(org)).toEqual([]);
  }, 30_000);

  it('name the organization left without administrator, and leave it waiting for another only when told to', async () => {
    const [org, admin] = [await addOrganization(), await newUser(h)];
    await addMember(org, admin.id, ['org_admin']);
    const refused = run('deactivate-account', '--email', admin.email);
    expect([refused.status, await userStatus(admin.id)]).toEqual([2, 'active']);
    expect(refused.said).toContain(`organizations=${org}`);
    const done = run('deactivate-account', '--email', admin.email, '--allow-last-admin');
    expect(done.status).toBe(0);
    expect(done.said).toContain(`deactivated user=${admin.id} invitations_revoked=0 organizations_awaiting_admin=${org}`);
    expect((await organizationState(org)).status).toBe('pending_admin');
    // Again, as after a cut run: there is nothing left to do.
    expect(run('deactivate-account', '--email', admin.email)).toMatchObject({ status: 0 });
  }, 60_000);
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
