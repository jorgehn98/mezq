import type { SessionState } from '@mezq/contracts/auth';
import { safeNext } from '../forms.ts';

/**
 * What travels between the sign-in steps in the history state (never in the URL): where to go once
 * signed in and a notice for the login page. A mailed link's token never goes here (link-fragment.ts).
 */
export interface AuthFlow {
  next?: string;
  notice?: Notice;
}

const NOTICES = ['ended', 'signedOut', 'invite', 'passwordChanged', 'passwordUnchanged', 'passwordUnknown'] as const;
type Notice = (typeof NOTICES)[number];

export function readFlow(state: unknown): AuthFlow {
  const raw = (state ?? {}) as Record<string, unknown>;
  const notice = NOTICES.find((n) => n === raw.notice);
  return { next: safeNext(raw.next), notice };
}

/** The page for a session's state: the pending TOTP step, or where the user was going. */
export function afterStep(state: SessionState, next: string | undefined): string {
  if (state === 'mfa_verify') return '/app/verify';
  if (state === 'mfa_enroll') return next?.startsWith('/app/enroll') ? next : '/app/enroll';
  return next && !/^\/app\/(login|verify|enroll)(\/|#|\?|$)/.test(next) ? next : '/app';
}

/**
 * Whether what refused an invitation's acceptance is already said by the way on the page offers
 * instead: signing in, which only someone without a session here is offered.
 */
export const saidBySigningIn = (code: string | undefined, signedIn: boolean) => !signedIn && (code === 'account_exists' || code === 'unauthenticated');

/** The parameters of a link's fragment (`#token=…&totp=1`), which never reaches a server log. */
export const fragment = (hash: string) => new URLSearchParams(hash.replace(/^#/, ''));
