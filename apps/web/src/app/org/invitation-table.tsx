import type { InvitationStatus, InvitationView } from '@mezq/contracts/orgs';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { useMessages, type Locale } from '~/i18n';
import { formatDateTime } from '../format.ts';
import { RoleBadges } from './roles.tsx';

const invitationBadge = (status: InvitationStatus) => (status === 'accepted' ? 'success' : status === 'pending' ? 'info' : 'neutral');

/**
 * Invitations with their state. Without `onAction` the table only shows them; with it, pending and
 * expired ones can be resent or revoked.
 */
export function InvitationTable({
  items,
  locale,
  busy = false,
  onAction,
}: {
  items: Pick<InvitationView, 'id' | 'email' | 'roles' | 'status' | 'expiresAt' | 'createdAt'>[];
  locale: Locale;
  busy?: boolean;
  onAction?: (id: string, command: 'resend' | 'revoke') => void;
}) {
  const m = useMessages().app;
  const t = m.invitations;
  return (
    <div className="overflow-x-auto rounded-lg border bg-card">
      <table className="w-full text-left text-sm">
        <thead className="border-b text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="px-4 py-2.5 font-medium">{t.email}</th>
            <th scope="col" className="px-4 py-2.5 font-medium">{t.roles}</th>
            <th scope="col" className="px-4 py-2.5 font-medium">{t.status}</th>
            <th scope="col" className="px-4 py-2.5 font-medium">{t.created}</th>
            <th scope="col" className="px-4 py-2.5 font-medium">{t.expires}</th>
            {onAction && (
              <th scope="col" className="px-4 py-2.5 font-medium">
                <span className="sr-only">{m.actions}</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody className="divide-y">
          {items.map((invitation) => (
            <tr key={invitation.id}>
              <td className="px-4 py-3 break-all">{invitation.email}</td>
              <td className="px-4 py-3">
                <RoleBadges roles={invitation.roles} />
              </td>
              <td className="px-4 py-3">
                <Badge variant={invitationBadge(invitation.status)}>{t.statuses[invitation.status]}</Badge>
              </td>
              <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">{formatDateTime(locale, invitation.createdAt)}</td>
              <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">{invitation.expiresAt ? formatDateTime(locale, invitation.expiresAt) : invitation.status === 'pending' ? t.notSent : null}</td>
              {onAction && (
              <td className="px-4 py-3">
                {(invitation.status === 'pending' || invitation.status === 'expired') && (
                  <span className="flex justify-end gap-2">
                    <Button variant="outline" size="sm" disabled={busy} aria-label={`${t.resend}: ${invitation.email}`} onClick={() => onAction(invitation.id, 'resend')}>
                      {t.resend}
                    </Button>
                    <Button variant="destructive" size="sm" disabled={busy} aria-label={`${t.revoke}: ${invitation.email}`} onClick={() => onAction(invitation.id, 'revoke')}>
                      {t.revoke}
                    </Button>
                  </span>
                )}
              </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
