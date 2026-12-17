import { LOCALES } from '@mezq/contracts';
import { adminInvitationRequest, type AdminInvitationRequest, type CommandResponse, type OperatorOrganizationDetail } from '@mezq/contracts/orgs';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router';
import { Field, FormMessage } from '~/components/field';
import { ContentSkeleton } from '~/components/page-skeleton';
import { PageHeader } from '~/components/page-header';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { Input, NativeSelect } from '~/components/ui/input';
import { fill, LOCALE_NAMES, useLocale, useMessages, type Locale } from '~/i18n';
import { api } from '../api.ts';
import { CommandDialog, type Command } from '../command-dialog.tsx';
import { errorText } from '../errors.ts';
import { formatDateTime } from '../format.ts';
import { validate } from '../forms.ts';
import { InvitationTable } from '../org/invitation-table.tsx';
import { PageError } from '../org/page-error.tsx';
import { organizationBadge } from './status.ts';

/**
 * `/app/ops/:id`: one organization in the operator console. The operator suspends and reactivates
 * it, and invites administrators only while it waits for its first one (ORG-D8); the API refuses
 * the rest, and its answer is shown as is.
 */
export default function OperatorOrganization() {
  const m = useMessages();
  const t = m.ops;
  const locale = useLocale();
  const id = useParams().id ?? '';
  const queryClient = useQueryClient();
  const base = `/api/ops/organizations/${encodeURIComponent(id)}`;
  const detail = useQuery({ queryKey: ['ops', 'organization', id], queryFn: () => api<OperatorOrganizationDetail>(base) });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['ops'] });

  const [form, setForm] = useState<{ email: string; locale: '' | Locale }>({ email: '', locale: '' });
  const [invalid, setInvalid] = useState(false);
  // Kept as a choice of text, so it follows a change of language.
  const [notice, setNotice] = useState<{ text: 'sent' | 'resent' | 'revoked' | 'done' | 'unchanged'; email?: string }>();
  const invite = useMutation({
    mutationFn: (body: AdminInvitationRequest) => api<{ id: string }>(`${base}/invitations`, { method: 'POST', body }),
    onSuccess: () => {
      setNotice({ text: 'sent', email: form.email.trim() });
      setForm({ email: '', locale: '' });
      refresh();
    },
  });
  const act = useMutation({
    mutationFn: ({ invitation, command }: { invitation: string; command: 'resend' | 'revoke' }) =>
      api<CommandResponse>(`${base}/invitations/${invitation}/${command}`, { method: 'POST' }),
    onSuccess: (_, { command }) => {
      setNotice({ text: command === 'resend' ? 'resent' : 'revoked' });
      refresh();
    },
  });
  const [statusCommand, setStatusCommand] = useState<'suspend' | 'reactivate'>();

  if (detail.isPending) return <ContentSkeleton />;
  if (detail.error) return <PageError error={detail.error} onRetry={() => void detail.refetch()} />;
  const org = detail.data;

  function submit(event: FormEvent) {
    event.preventDefault();
    setNotice(undefined);
    const checked = validate(adminInvitationRequest, { email: form.email, ...(form.locale ? { locale: form.locale } : {}) });
    setInvalid(!checked.ok);
    if (checked.ok) invite.mutate(checked.data);
  }

  const command: Command | undefined = statusCommand && {
    title: fill(statusCommand === 'suspend' ? t.suspendTitle : t.reactivateTitle, { name: org.name }),
    text: statusCommand === 'suspend' ? t.suspendText : t.reactivateText,
    submit: statusCommand === 'suspend' ? t.suspend : t.reactivate,
    destructive: statusCommand === 'suspend',
    reason: true,
    run: (reason) => api<CommandResponse>(`${base}/${statusCommand}`, { method: 'POST', body: { reason } }),
    onDone: (result) => {
      setNotice({ text: (result as CommandResponse).status === 'unchanged' ? 'unchanged' : 'done' });
      refresh();
    },
  };

  return (
    <>
      <Link to="/app/ops" className="mb-4 inline-flex items-center gap-1.5 text-sm text-link underline-offset-4 hover:underline">
        <ArrowLeft aria-hidden className="size-4" />
        {t.back}
      </Link>
      <PageHeader
        title={org.name}
        description={t.description}
        actions={
          <Button variant={org.status === 'suspended' ? 'outline' : 'destructive'} onClick={() => setStatusCommand(org.status === 'suspended' ? 'reactivate' : 'suspend')}>
            {org.status === 'suspended' ? t.reactivate : t.suspend}
          </Button>
        }
      />

      <dl className="mt-6 grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <dt className="text-xs text-muted-foreground">{t.slug}</dt>
          <dd className="font-mono">{org.slug}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t.status}</dt>
          <dd>
            <Badge variant={organizationBadge(org.status)}>{t.statuses[org.status]}</Badge>
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t.defaultLocale}</dt>
          <dd>{LOCALE_NAMES[org.defaultLocale]}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t.created}</dt>
          <dd>{formatDateTime(locale, org.createdAt)}</dd>
        </div>
      </dl>

      {notice && (
        <div className="mt-6">
          <FormMessage tone="success">
            {notice.text === 'done' || notice.text === 'unchanged' ? m.app.members[notice.text] : fill(m.app.invitations[notice.text], { email: notice.email ?? '' })}
          </FormMessage>
        </div>
      )}

      <section aria-labelledby="admins-title" className="mt-8">
        <h2 id="admins-title" className="text-base font-semibold">
          {t.adminsTitle}
        </h2>
        {org.admins.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">{t.noAdmins}</p>
        ) : (
          <ul className="mt-3 divide-y rounded-lg border bg-card">
            {org.admins.map((admin) => (
              <li key={admin.userId} className="px-4 py-3 text-sm">
                <span className="block font-medium">{admin.displayName}</span>
                <span className="block text-xs break-all text-muted-foreground">{admin.email}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {org.status === 'pending_admin' && (
        <section aria-labelledby="invite-admin" className="mt-10 rounded-lg border bg-card p-5 sm:p-6">
          <h2 id="invite-admin" className="text-base font-semibold">
            {t.inviteTitle}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">{t.inviteText}</p>
          <form noValidate onSubmit={submit} className="mt-4 grid max-w-xl gap-5">
            {invite.error && <FormMessage tone="error">{errorText(m, invite.error)}</FormMessage>}
            <Field label={m.app.invitations.email} error={invalid ? m.auth.fields.email : undefined}>
              {(c) => <Input {...c} type="email" autoComplete="off" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />}
            </Field>
            <Field label={m.app.invitations.locale}>
              {(c) => (
                <NativeSelect {...c} className="w-56" value={form.locale} onChange={(e) => setForm({ ...form, locale: e.target.value as '' | Locale })}>
                  <option value="">{m.app.invitations.localeDefault}</option>
                  {LOCALES.map((l) => (
                    <option key={l} value={l}>
                      {LOCALE_NAMES[l]}
                    </option>
                  ))}
                </NativeSelect>
              )}
            </Field>
            <Button type="submit" className="justify-self-start" disabled={invite.isPending}>
              {t.invite}
            </Button>
          </form>
        </section>
      )}

      <section aria-labelledby="org-invitations" className="mt-10 grid gap-4">
        <h2 id="org-invitations" className="text-base font-semibold">
          {t.invitationsTitle}
        </h2>
        {act.error && <FormMessage tone="error">{errorText(m, act.error)}</FormMessage>}
        {org.invitations.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t.noInvitations}</p>
        ) : (
          <InvitationTable
            items={org.invitations}
            locale={locale}
            busy={act.isPending}
            onAction={(invitation, command) => {
              setNotice(undefined);
              act.mutate({ invitation, command });
            }}
          />
        )}
      </section>
      <CommandDialog command={command} onClose={() => setStatusCommand(undefined)} />
    </>
  );
}
