import { acceptInvitationRequest, invitationTokenRequest, ROLES, type AcceptInvitationRequest, type AcceptInvitationResponse, type InvitationPreview } from '@mezq/contracts/orgs';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Form } from '~/components/form';
import { Badge } from '~/components/ui/badge';
import { Button, buttonVariants } from '~/components/ui/button';
import { Input } from '~/components/ui/input';
import { Skeleton } from '~/components/ui/skeleton';
import { fill, suggestLocale, useLocale, useMessages } from '~/i18n';
import { api, isApiError } from '../api.ts';
import { errorText } from '../errors.ts';
import { passwordFits, validate } from '../forms.ts';
import { formatDateTime } from '../format.ts';
import { announceSessionChange, useSession, useSignOut } from '../session.ts';
import { AuthPage } from './auth-page.tsx';
import { saidBySigningIn } from './flow.ts';
import { holdLink, releaseLink, useLinkFragment } from './link-fragment.ts';

/**
 * `/app/invite#token=…` (ORG-D5). Opening it consumes nothing (mail scanners open links): it only
 * shows what the invitation offers. A new account is created with a password and goes on to TOTP
 * enrollment; an existing one signs in and accepts.
 */
export default function Invite() {
  const token = useLinkFragment().params?.get('token') ?? '';
  return <InviteFlow key={token} token={token} />;
}

function InviteFlow({ token }: { token: string }) {
  const m = useMessages();
  const t = m.auth.invite;
  const locale = useLocale();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const valid = validate(invitationTokenRequest, { token }).ok;
  const preview = useQuery({
    queryKey: ['invitation', token],
    queryFn: () => api<InvitationPreview>('/api/invitations/inspect', { method: 'POST', body: { token } }),
    enabled: valid,
  });
  // The invitation's own language, for who has not chosen one here.
  const invitedIn = preview.data?.locale;
  useEffect(() => {
    if (invitedIn) suggestLocale(invitedIn);
  }, [invitedIn]);
  const session = useSession();
  const signedIn = session.data?.state === 'active';
  // Another account is signed in here: sign it out and come back with the invitation still in memory.
  const signOut = useSignOut({ next: '/app/invite', notice: 'invite' });
  const holdInvitation = () => holdLink('/app/invite', new URLSearchParams({ token }));

  const [values, setValues] = useState({ password: '', repeat: '' });
  const [invalid, setInvalid] = useState(new Set<string>());
  const accept = useMutation({
    mutationFn: (body: AcceptInvitationRequest) => api<AcceptInvitationResponse>('/api/invitations/accept', { method: 'POST', body }),
    onSuccess: (result) => {
      const target = `/app/o/${result.organization.slug}`;
      releaseLink('/app/invite');
      if (result.state === 'mfa_enroll') {
        queryClient.clear();
        announceSessionChange();
        void navigate('/app/enroll', { replace: true, state: { next: target } });
      } else {
        // The token is spent: its preview is dropped, never asked for again (it would answer 404).
        queryClient.removeQueries({ queryKey: ['invitation'] });
        void queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'invitation' });
        void navigate(target, { replace: true });
      }
    },
  });

  if (!valid || isApiError(preview.error, 404)) {
    return (
      <AuthPage title={t.title}>
        <FormMessage tone="error">{t.invalid}</FormMessage>
      </AuthPage>
    );
  }
  if (preview.isPending || session.isPending) {
    return (
      <AuthPage title={t.title}>
        <div role="status" className="grid gap-3">
          <span className="sr-only">{t.checking}</span>
          <Skeleton aria-hidden className="h-5 w-64" />
          <Skeleton aria-hidden className="h-24 w-full" />
        </div>
      </AuthPage>
    );
  }
  if (preview.error) {
    return (
      <AuthPage title={t.title}>
        <FormMessage tone="error">{errorText(m, preview.error)}</FormMessage>
      </AuthPage>
    );
  }

  const invitation = preview.data;
  const code = isApiError(accept.error) ? accept.error.code : undefined;
  // The address may have got its account since the invitation was read (created, and then the acceptance failed).
  const hasAccount = invitation.account === 'existing' || code === 'account_exists' || code === 'unauthenticated';
  const outcome =
    code === 'invalid_invitation' ? t.invalid
    : code === 'wrong_account' ? t.wrongAccount
    : code === 'already_member' ? t.alreadyMember
    : code === 'operator_account' ? t.operatorAccount
    : accept.error && !saidBySigningIn(code, signedIn) ? errorText(m, accept.error)
    : undefined;

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const checked = validate(acceptInvitationRequest, { token, password: values.password });
    const fields = checked.ok ? new Set<string>() : checked.fields;
    if (!passwordFits(values.password)) fields.add('password');
    if (values.repeat !== values.password) fields.add('repeat');
    setInvalid(fields);
    if (checked.ok && fields.size === 0) accept.mutate(checked.data);
    else focusFirstInvalid(form);
  }

  return (
    <AuthPage title={t.title} text={fill(t.text, { organization: invitation.organization.name })}>
      <div className="grid gap-6">
        <dl className="grid gap-3 rounded-lg border bg-background p-4 text-sm">
          {/* The name an account is created with (ORG-D9); one that exists keeps its own. */}
          {!hasAccount && !signedIn && (
            <div className="grid gap-0.5">
              <dt className="text-xs text-muted-foreground">{t.displayName}</dt>
              <dd className="font-medium break-words">{invitation.displayName}</dd>
            </div>
          )}
          <div className="grid gap-0.5">
            <dt className="text-xs text-muted-foreground">{t.email}</dt>
            <dd className="break-all">{invitation.email}</dd>
          </div>
          <div className="grid gap-1">
            <dt className="text-xs text-muted-foreground">{t.roles}</dt>
            <dd className="flex flex-wrap gap-1.5">
              {ROLES.filter((role) => invitation.roles.includes(role)).map((role) => (
                <Badge key={role} variant="outline">
                  {m.app.roles[role]}
                </Badge>
              ))}
            </dd>
          </div>
          <div className="grid gap-0.5">
            <dt className="text-xs text-muted-foreground">{t.expires}</dt>
            <dd>{formatDateTime(locale, invitation.expiresAt)}</dd>
          </div>
        </dl>

        {outcome && <FormMessage tone="error">{outcome}</FormMessage>}
        {signOut.isError && <FormMessage tone="error">{m.app.user.signOutFailed}</FormMessage>}

        {signedIn ? (
          <div className="flex flex-wrap gap-3">
            {code === 'already_member' ? (
              <Link to="/app" className={buttonVariants({ size: 'lg' })}>
                {t.goToOrganization}
              </Link>
            ) : (
              <Button size="lg" disabled={accept.isPending || code === 'invalid_invitation'} onClick={() => accept.mutate({ token })}>
                {t.accept}
              </Button>
            )}
            {code === 'wrong_account' && (
              <Button variant="outline" size="lg" onClick={() => {
                  holdInvitation();
                  signOut.mutate();
                }}
              >
                {t.signOut}
              </Button>
            )}
          </div>
        ) : hasAccount ? (
          <div className="grid gap-4">
            <p className="text-sm">{t.existing}</p>
            <Link
              to="/app/login"
              state={{ next: '/app/invite', notice: 'invite' }}
              onClick={holdInvitation}
              className={buttonVariants({ size: 'lg', className: 'justify-self-start' })}
            >
              {t.signIn}
            </Link>
          </div>
        ) : (
          <Form pending={accept.isPending} onSubmit={create} className="grid gap-5">
            <div className="grid gap-2 text-sm">
              <p>{t.newAccount}</p>
              <p className="text-muted-foreground">{t.nameNote}</p>
            </div>
            <Field label={t.password} hint={t.passwordHint} error={invalid.has('password') ? m.auth.fields.newPassword : undefined}>
              {(control) => (
                <Input {...control} type="password" autoComplete="new-password" value={values.password} onChange={(e) => setValues({ ...values, password: e.target.value })} />
              )}
            </Field>
            <Field label={t.repeat} error={invalid.has('repeat') ? t.mismatch : undefined}>
              {(control) => (
                <Input {...control} type="password" autoComplete="new-password" value={values.repeat} onChange={(e) => setValues({ ...values, repeat: e.target.value })} />
              )}
            </Field>
            <Button type="submit" size="lg">
              {t.create}
            </Button>
          </Form>
        )}
      </div>
    </AuthPage>
  );
}
