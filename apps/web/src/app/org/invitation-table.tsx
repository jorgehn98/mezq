import type { InvitationStatus, InvitationView } from '@mezq/contracts/orgs';
import { FormMessage } from '~/components/field';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { fill, useMessages, type Locale } from '~/i18n';
import { formatDateTime } from '../format.ts';
import { RoleBadges } from './roles.tsx';

const invitationBadge = (status: InvitationStatus) => (status === 'accepted' ? 'success' : status === 'pending' ? 'info' : 'neutral');

type Item = Pick<InvitationView, 'id' | 'displayName' | 'email' | 'roles' | 'status' | 'mail' | 'expiresAt' | 'createdAt'> & Partial<Pick<InvitationView, 'invitedBy'>>;

/** How soon to read the list again: while the mail of one of its invitations is on its way, or not at all. */
export const mailPoll = (items: readonly Pick<InvitationView, 'status' | 'mail'>[] | undefined): number | false => (items?.some((i) => i.status === 'pending' && i.mail === 'pending') ? 5_000 : false);

/** What came of the last command on an invitation; when its mail then fails, that is what it says. */
export function InvitationNotice({ notice, items }: { notice: { text: 'sent' | 'resent' | 'revoked'; id: string; email: string }; items: readonly Item[] }) {
  const t = useMessages().app.invitations;
  const now = items.find((i) => i.id === notice.id);
  if (now?.status === 'pending' && now.mail === 'failed') return <FormMessage tone="error">{`${t.mailFailed}: ${now.email}. ${t.mailFailedText}`}</FormMessage>;
  return <FormMessage tone="success">{fill(t[notice.text], { email: notice.email })}</FormMessage>;
}

/**
 * Invitations with their state. Without `onAction` the table only shows them; with it, pending and
 * expired ones can be resent or revoked. Who sent each one shows under its date when the items say so.
 */
export function InvitationTable({ items, locale, busy = false, onAction }: { items: readonly Item[]; locale: Locale; busy?: boolean; onAction?: (invitation: Item, command: 'resend' | 'revoke') => void }) {
  const m = useMessages().app;
  const t = m.invitations;
  return (
    <div className="relative overflow-x-auto rounded-lg border bg-card">
      <table className="w-full text-left text-sm">
        <thead className="border-b text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="px-4 py-2.5 font-medium">{t.person}</th>
            <th scope="col" className="px-4 py-2.5 font-medium">{t.roles}</th>
            <th scope="col" className="px-4 py-2.5 font-medium">{t.status}</th>
            <th scope="col" className="px-4 py-2.5 font-medium">{t.created}</th>
            {onAction && (
              <th scope="col" className="px-4 py-2.5 font-medium">
                <span className="sr-only">{m.actions}</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody className="divide-y">
          {items.map((invitation) => {
            const mail = invitation.status === 'pending' ? invitation.mail : undefined;
            return (
              <tr key={invitation.id}>
                <td className="min-w-44 px-4 py-3">
                  {invitation.displayName && <span className="block font-medium">{invitation.displayName}</span>}
                  <span className={invitation.displayName ? 'block text-xs break-all text-muted-foreground' : 'block break-all'}>{invitation.email}</span>
                </td>
                <td className="px-4 py-3">
                  <RoleBadges roles={invitation.roles} />
                </td>
                <td className="min-w-48 px-4 py-3">
                  {mail === 'failed' ? <Badge variant="danger">{t.mailFailed}</Badge> : <Badge variant={invitationBadge(invitation.status)}>{t.statuses[invitation.status]}</Badge>}
                  <span className="mt-1 block text-xs text-muted-foreground">
                    {mail === 'failed' ? t.mailFailedText : mail === 'pending' ? t.notSent : invitation.expiresAt && `${t.expires}: ${formatDateTime(locale, invitation.expiresAt)}`}
                  </span>
                  {mail === 'unconfirmed' && <span className="mt-1 block text-xs text-warning">{t.mailUnconfirmed}</span>}
                </td>
                <td className="px-4 py-3 text-muted-foreground">
                  <span className="block whitespace-nowrap">{formatDateTime(locale, invitation.createdAt)}</span>
                  {invitation.invitedBy && <span className="block text-xs">{fill(t.invitedBy, { name: invitation.invitedBy })}</span>}
                </td>
                {onAction && (
                  <td className="px-4 py-3">
                    {(invitation.status === 'pending' || invitation.status === 'expired') && (
                      <span className="flex justify-end gap-2">
                        <Button variant="outline" size="sm" disabled={busy} aria-label={`${t.resend}: ${invitation.email}`} onClick={() => onAction(invitation, 'resend')}>
                          {t.resend}
                        </Button>
                        <Button variant="destructive" size="sm" disabled={busy} aria-label={`${t.revoke}: ${invitation.email}`} onClick={() => onAction(invitation, 'revoke')}>
                          {t.revoke}
                        </Button>
                      </span>
                    )}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}