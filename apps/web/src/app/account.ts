import type { SessionResponse } from '@mezq/contracts/auth';
import { createContext, use } from 'react';

export type Account = Extract<SessionResponse, { state: 'active' }>['user'];

/** The account of the active session, provided by the app shell to every page inside it. */
export const AccountContext = createContext<Account | undefined>(undefined);

export function useAccount(): Account {
  const account = use(AccountContext);
  if (!account) throw new Error('useAccount outside the app shell');
  return account;
}

/**
 * The prefix of every query of an authenticated page: the account it was fetched for. Tabs share
 * the session cookie, so a sign-in in another tab changes whose data the next answer holds; keyed
 * by account, nothing cached for one account is ever shown to another.
 */
export const useAccountKey = () => ['as', useAccount().id] as const;
