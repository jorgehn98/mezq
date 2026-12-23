import { reasonText } from '@mezq/contracts/auth';
import { sql, type Kysely } from 'kysely';
import type pg from 'pg';
import { now } from '../../kernel/clock.ts';
import type { DB as IdentityDB } from '../../kernel/db/types/identity.ts';
import { schemaDb } from '../../kernel/db.ts';
import { actions } from './actions.ts';
import { audit, NO_ENROLL_LINK, normalizeEmail, reopenAccount, revokeAll, scheduleBanSync, SYSTEM, type RequestContext, type Trx } from './accounts.ts';

/** The commands run at a terminal, outside any request. */
const TERMINAL: RequestContext = { ip: null, requestId: null };

export type OwnerOutcome<T extends string> = { status: T | 'not_found' | 'invalid_reason'; userId: string | null };

/** What a deactivation asks the organizations core, which this one cannot know (0012). */
export interface DeactivationOptions {
  /** The organizations it would leave without an administrator who can sign in, their rows held from before the account's (IDN-D13). */
  lastAdministratorOf: (trx: Trx, userId: string) => Promise<string[]>;
  allowLastAdmin: boolean;
}

/**
 * The account commands of the platform's owner (`pnpm ops:revoke-operator`, `ops:deactivate-account`
 * and `ops:unlock-account`, IDN-D20), for a pool of the migration owner: the application's role can
 * neither read nor write the operator list. Each one is a single transaction with the account row
 * locked, ends with its event on the platform stream (actor `system`: the reason says who asked) and
 * never calls Auth: the server's identity.sync_ban applies the ban.
 */
export function ownerCommands(pool: pg.Pool) {
  const db: Kysely<IdentityDB> = schemaDb<IdentityDB>(pool, 'identity');

  type Account = { id: string; email: string; status: string; busy: boolean };
  /** Runs `command` on the account of `email`, its row locked, once the reason is one the trail can hold; `before` takes first what is locked before an account. */
  async function onAccount<T extends string>(email: string, reason: string, command: (trx: Trx, user: Account, reason: string) => Promise<T>, before?: (trx: Trx, userId: string) => Promise<void>): Promise<OwnerOutcome<T>> {
    const valid = reasonText.safeParse(reason);
    if (!valid.success) return { status: 'invalid_reason', userId: null };
    return db.transaction().execute(async (trx) => {
      if (before) {
        const known = await trx.selectFrom('users').select('id').where('email', '=', normalizeEmail(email)).executeTakeFirst();
        if (known) await before(trx, known.id);
      }
      const user = await trx
        .selectFrom('users')
        .select(['id', 'email', 'status', sql<boolean>`lease_until is not null and lease_until > clock_timestamp()`.as('busy')])
        .where('email', '=', normalizeEmail(email))
        .forUpdate()
        .executeTakeFirst();
      if (!user) return { status: 'not_found' as const, userId: null };
      return { status: await command(trx, user, valid.data), userId: user.id };
    });
  }

  return {
    /**
     * Withdraws the operator role and ends the account's sessions. Every operator row is locked, in one
     * order, so two withdrawals at once cannot both leave the other as the last one: the last operator
     * whose account still works goes only with `allowLast`, because nobody is then left in the console.
     */
    revokeOperator: (email: string, reason: string, options: { allowLast: boolean }) =>
      onAccount(email, reason, async (trx, user, why): Promise<'revoked' | 'not_operator' | 'last_operator'> => {
        const operators = (await trx.selectFrom('platform_operators').select('user_id').orderBy('user_id').forUpdate().execute()).map((o) => o.user_id);
        if (!operators.includes(user.id)) return 'not_operator';
        const others = operators.filter((id) => id !== user.id);
        const working = others.length > 0 && (await trx.selectFrom('users').select('id').where('id', 'in', others).where('status', '<>', 'deactivated').executeTakeFirst()) !== undefined;
        if (!working && !options.allowLast) return 'last_operator';
        await trx.deleteFrom('platform_operators').where('user_id', '=', user.id).execute();
        const sessions = await revokeAll(trx, user.id, now());
        await audit(trx, TERMINAL, { actor: SYSTEM, action: actions.operatorRevoked, object: { type: 'user', id: user.id }, oldValues: { operator: true }, newValues: { operator: false, sessions }, reason: why });
        return 'revoked';
      }),

    /**
     * Deactivates an account for good: its sessions end, a pending enrollment or recovery link dies and
     * Auth bars it. An operator's role is withdrawn first (`operator`), so that the rule of the last one
     * has a single home. One that would leave an organization with no administrator who can sign in is
     * refused (`last_admin`, with those organizations) unless `allowLastAdmin`: no command brings the
     * account back. The memberships stay as they are; an account that is not active enters nowhere.
     */
    async deactivateAccount(email: string, reason: string, options: DeactivationOptions): Promise<OwnerOutcome<'deactivated' | 'already_deactivated' | 'operator' | 'last_admin'> & { organizations: string[] }> {
      let organizations: string[] = [];
      const outcome = await onAccount(email, reason, async (trx, user, why): Promise<'deactivated' | 'already_deactivated' | 'operator' | 'last_admin'> => {
        if (user.status === 'deactivated') return 'already_deactivated';
        if (await trx.selectFrom('platform_operators').select('user_id').where('user_id', '=', user.id).executeTakeFirst()) return 'operator';
        if (organizations.length > 0 && !options.allowLastAdmin) return 'last_admin';
        const at = now();
        await trx.updateTable('users').set({ status: 'deactivated', ...NO_ENROLL_LINK }).where('id', '=', user.id).execute();
        const sessions = await revokeAll(trx, user.id, at);
        await scheduleBanSync(trx, user.id, String(at.getTime()));
        await audit(trx, TERMINAL, { actor: SYSTEM, action: actions.accountDeactivated, object: { type: 'user', id: user.id }, oldValues: { status: user.status }, newValues: { status: 'deactivated', sessions }, reason: why });
        return 'deactivated';
      }, async (trx, userId) => {
        organizations = await options.lastAdministratorOf(trx, userId);
      });
      return { ...outcome, organizations: outcome.status === 'already_deactivated' ? [] : organizations };
    },

    /**
     * Unlocks a locked account nobody can unlock from the application: one that is an active member of
     * no organization (`isMember` answers `member` otherwise), an operator's included. `busy` while
     * another operation holds it.
     */
    unlockAccount: (email: string, reason: string, options: { isMember: (trx: Trx, userId: string) => Promise<boolean> }) =>
      onAccount(email, reason, async (trx, user, why): Promise<'unlocked' | 'not_locked' | 'member' | 'busy'> => {
        if (user.status !== 'locked') return 'not_locked';
        if (await options.isMember(trx, user.id)) return 'member';
        if (user.busy) return 'busy';
        await reopenAccount(trx, user, now());
        await audit(trx, TERMINAL, { actor: SYSTEM, action: actions.accountUnlocked, object: { type: 'user', id: user.id }, oldValues: { status: 'locked' }, newValues: { status: 'active' }, reason: why });
        return 'unlocked';
      }),
  };
}