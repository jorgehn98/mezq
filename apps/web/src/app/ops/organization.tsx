import { LOCALES } from '@mezq/contracts';
import type { OperatorCommandResponse } from '@mezq/contracts/auth';
import { usdAmount, type AiBudgetView } from '@mezq/contracts/ai';
import { adminInvitationRequest, type AdminInvitationRequest, type CommandResponse, type OperatorOrganizationDetail } from '@mezq/contracts/orgs';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Form } from '~/components/form';
import { PageHeader } from '~/components/page-header';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { Input, NativeSelect } from '~/components/ui/input';
import { fill, LOCALE_NAMES, useLocale, useMessages, type Locale } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { api } from '../api.ts';
import { CommandDialog, type Command } from '../command-dialog.tsx';
import { errorText } from '../errors.ts';
import { formatDateTime, formatUsd } from '../format.ts';
import { validate } from '../forms.ts';
import { RefreshFailed } from '../load-error.tsx';
import { InvitationTable } from '../org/invitation-table.tsx';
import { ReadPending } from '../org/page-error.tsx';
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
  const accountKey = useAccountKey();
  // Read again on every visit: whether the operator may still manage invitations depends on its current status.
  const detail = useQuery({ queryKey: [...accountKey, 'ops', 'organization', id], queryFn: () => api<OperatorOrganizationDetail>(base), staleTime: 0 });
  // The AI budget composed next to the organization's metadata (AI-D4): its limit and this month's use.
  const budget = useQuery({ queryKey: [...accountKey, 'ops', 'organization', id, 'ai-budget'], queryFn: () => api<AiBudgetView>(`${base}/ai-budget`), staleTime: 0 });
  const [amount, setAmount] = useState('');
  const [amountInvalid, setAmountInvalid] = useState(false);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: [...accountKey, 'ops'] });

  const [form, setForm] = useState<{ email: string; locale: '' | Locale }>({ email: '', locale: '' });
  const [invalid, setInvalid] = useState(false);
  // Kept as a choice of text, so it follows a change of language.
  const [notice, setNotice] = useState<{ text: 'sent' | 'resent' | 'revoked' | 'done' | 'unchanged' | 'unlocked' | 'notLocked' | 'mfaWasReset' | 'budgetChanged'; email?: string }>();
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
  type Pending = { kind: 'suspend' | 'reactivate' | 'budget' } | { kind: 'unlock' | 'resetMfa'; admin: { userId: string; displayName: string } };
  const [pending, setPending] = useState<Pending>();

  if (!detail.data) return <ReadPending query={detail} />;
  const org = detail.data;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setNotice(undefined);
    const checked = validate(adminInvitationRequest, { email: form.email, ...(form.locale ? { locale: form.locale } : {}) });
    setInvalid(!checked.ok);
    if (checked.ok) invite.mutate(checked.data);
    else focusFirstInvalid(event.currentTarget);
  }

  // The operator's audited commands: the organization's status, and an administrator's account
  // (IDN-D10: unlock, or reset MFA when the TOTP is lost), each with its reason.
  function commandFor(p: Pending): Command {
    if (p.kind === 'budget') {
      // A decimal comma is read as the point the contract expects.
      const typed = amount.trim().replace(',', '.');
      return {
        title: fill(t.changeBudgetTitle, { name: org.name }),
        text: t.changeBudgetText,
        submit: t.changeBudget,
        reason: true,
        extra: (
          <Field label={t.budgetAmount} error={amountInvalid ? m.auth.fields.amount : undefined}>
            {(c) => <Input {...c} inputMode="decimal" autoComplete="off" className="w-40" value={amount} onChange={(e) => setAmount(e.target.value)} />}
          </Field>
        ),
        valid: () => {
          const ok = usdAmount.safeParse(typed).success;
          setAmountInvalid(!ok);
          return ok;
        },
        run: (reason) => api<CommandResponse>(`${base}/ai-budget`, { method: 'POST', body: { monthlyLimitUsd: typed, reason } }),
        onDone: () => {
          setNotice({ text: 'budgetChanged' });
          refresh();
        },
      };
    }
    if (!('admin' in p)) {
      return {
        title: fill(p.kind === 'suspend' ? t.suspendTitle : t.reactivateTitle, { name: org.name }),
        text: p.kind === 'suspend' ? t.suspendText : t.reactivateText,
        submit: p.kind === 'suspend' ? t.suspend : t.reactivate,
        destructive: p.kind === 'suspend',
        reason: true,
        run: (reason) => api<CommandResponse>(`${base}/${p.kind}`, { method: 'POST', body: { reason } }),
        onDone: (result) => {
          setNotice({ text: (result as CommandResponse).status === 'unchanged' ? 'unchanged' : 'done' });
          refresh();
        },
      };
    }
    const unlock = p.kind === 'unlock';
    const { admin } = p;
    return {
      title: fill(unlock ? t.unlockTitle : t.resetMfaTitle, { name: admin.displayName }),
      text: unlock ? t.unlockText : t.resetMfaText,
      submit: unlock ? t.unlock : t.resetMfa,
      destructive: !unlock,
      reason: true,
      run: (reason) =>
        api<OperatorCommandResponse>(`/api/ops/identity/users/${admin.userId}/${unlock ? 'unlock' : 'mfa/reset'}`, { method: 'POST', body: { reason } }),
      onDone: (result) => {
        const status = (result as OperatorCommandResponse).status;
        setNotice({ text: status === 'unlocked' ? 'unlocked' : status === 'not_locked' ? 'notLocked' : 'mfaWasReset' });
        refresh();
      },
    };
  }
  const noticeText =
    notice &&
    (notice.text === 'done' || notice.text === 'unchanged'
      ? m.app.members[notice.text]
      : notice.text === 'unlocked' || notice.text === 'notLocked' || notice.text === 'mfaWasReset' || notice.text === 'budgetChanged'
        ? t[notice.text]
        : fill(m.app.invitations[notice.text], { email: notice.email ?? '' }));
  // Only while the organization waits for its first administrator does the operator manage its invitations (ORG-D8).
  const managesInvitations = org.status === 'pending_admin';

  return (
    <>
      <Link to="/app/ops" className="mb-4 inline-flex items-center gap-1.5 text-sm text-link underline-offset-4 hover:underline">
        <ArrowLeft aria-hidden className="size-4" />
        {t.back}
      </Link>
      <PageHeader
        title={org.name}
        description={t.detailDescription}
        actions={
          <Button variant={org.status === 'suspended' ? 'outline' : 'destructive'} onClick={() => setPending({ kind: org.status === 'suspended' ? 'reactivate' : 'suspend' })}>
            {org.status === 'suspended' ? t.reactivate : t.suspend}
          </Button>
        }
      />

      {detail.error && (
        <div className="mt-6">
          <RefreshFailed query={detail} />
        </div>
      )}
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
          <FormMessage tone="success">{noticeText}</FormMessage>
        </div>
      )}

      <section aria-labelledby="budget-title" className="mt-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="budget-title" className="text-base font-semibold">
            {t.budgetTitle}
          </h2>
          <Button
            variant="outline"
            size="sm"
            disabled={!budget.data}
            onClick={() => {
              setNotice(undefined);
              setAmountInvalid(false);
              // In the interface language's own decimal separator; either one is read back.
              setAmount(budget.data?.limitMicroUsd == null ? '' : new Intl.NumberFormat(locale === 'es' ? 'es-ES' : 'en-GB', { useGrouping: false, maximumFractionDigits: 2 }).format(budget.data.limitMicroUsd / 1_000_000));
              setPending({ kind: 'budget' });
            }}
          >
            {t.changeBudget}
          </Button>
        </div>
        <p className="mt-1 max-w-[38rem] text-sm text-muted-foreground">{t.budgetText}</p>
        {budget.error ? (
          <div className="mt-3">
            <FormMessage tone="error">{errorText(m, budget.error)}</FormMessage>
          </div>
        ) : budget.data && (
          <dl className="mt-3 grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <dt className="text-xs text-muted-foreground">{t.budgetLimit}</dt>
              <dd className="tabular-nums">{budget.data.limitMicroUsd === null ? t.budgetNone : budget.data.limitMicroUsd === 0 ? t.budgetDisabled : formatUsd(locale, budget.data.limitMicroUsd)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t.budgetUsed}</dt>
              <dd className="tabular-nums">{formatUsd(locale, budget.data.usedMicroUsd)}</dd>
            </div>
          </dl>
        )}
      </section>

      <section aria-labelledby="admins-title" className="mt-8">
        <h2 id="admins-title" className="text-base font-semibold">
          {t.adminsTitle}
        </h2>
        {org.admins.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">{t.noAdmins}</p>
        ) : (
          <ul className="mt-3 divide-y rounded-lg border bg-card">
            {org.admins.map((admin) => (
              <li key={admin.userId} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
                <span>
                  <span className="flex flex-wrap items-center gap-2 font-medium">
                    {admin.displayName}
                    {admin.accountStatus !== 'active' && <Badge variant={admin.accountStatus === 'locked' ? 'danger' : 'neutral'}>{m.app.members.accountStatus[admin.accountStatus]}</Badge>}
                  </span>
                  <span className="block text-xs break-all text-muted-foreground">{admin.email}</span>
                </span>
                <span className="flex flex-wrap gap-2">
                  {/* Unlocking applies to a locked account only; resetting MFA is the rarer, secondary step. */}
                  {admin.accountStatus === 'locked' && (
                    <Button variant="outline" size="sm" aria-label={`${t.unlock}: ${admin.displayName}`} onClick={() => setPending({ kind: 'unlock', admin })}>
                      {t.unlock}
                    </Button>
                  )}
                  <Button variant="outline" size="sm" aria-label={`${t.resetMfa}: ${admin.displayName}`} onClick={() => setPending({ kind: 'resetMfa', admin })}>
                    {t.resetMfa}
                  </Button>
                </span>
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
          <Form pending={invite.isPending} onSubmit={submit} className="mt-4 grid max-w-xl gap-5">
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
            <Button type="submit" className="justify-self-start">
              {t.invite}
            </Button>
          </Form>
        </section>
      )}

      <section aria-labelledby="org-invitations" className="mt-10 grid gap-4">
        <h2 id="org-invitations" className="text-base font-semibold">
          {t.invitationsTitle}
        </h2>
        {!managesInvitations && org.invitations.length > 0 && <p className="text-sm text-muted-foreground">{t.invitationsReadOnly}</p>}
        {act.error && <FormMessage tone="error">{errorText(m, act.error)}</FormMessage>}
        {org.invitations.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t.noInvitations}</p>
        ) : (
          <InvitationTable
            items={org.invitations}
            locale={locale}
            busy={act.isPending}
            onAction={
              managesInvitations
                ? (invitation, command) => {
                    setNotice(undefined);
                    act.mutate({ invitation, command });
                  }
                : undefined
            }
          />
        )}
      </section>
      <CommandDialog command={pending && commandFor(pending)} onClose={() => setPending(undefined)} />
    </>
  );
}
