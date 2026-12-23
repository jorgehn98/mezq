import { LOCALES } from '@mezq/contracts';
import type { OperatorCommandResponse } from '@mezq/contracts/auth';
import { usdAmount, type AiBudgetView } from '@mezq/contracts/ai';
import { adminInvitationRequest, displayName, memberLookupRequest, type AdminInvitationRequest, type CommandResponse, type OperatorMember, type OperatorOrganizationDetail } from '@mezq/contracts/orgs';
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
import { api, isApiError } from '../api.ts';
import { CommandDialog, type Command } from '../command-dialog.tsx';
import { errorText } from '../errors.ts';
import { formatDateTime, formatUsd } from '../format.ts';
import { validate } from '../forms.ts';
import { RefreshFailed } from '../load-error.tsx';
import { InvitationNotice, InvitationTable, mailPoll } from '../org/invitation-table.tsx';
import { ReadPending } from '../org/page-error.tsx';
import { organizationBadge } from './status.ts';

/**
 * `/app/ops/:id`: one organization in the operator console. The operator suspends and reactivates
 * it, invites administrators only while it waits for its first one, and unlocks, resets the MFA or
 * corrects the name of any member, found by exact email, at the organization's request (ORG-D8); the
 * API refuses the rest, and its answer is shown as is.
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
  const detail = useQuery({ queryKey: [...accountKey, 'ops', 'organization', id], queryFn: () => api<OperatorOrganizationDetail>(base, { poll: true }), staleTime: 0, refetchInterval: (q) => mailPoll(q.state.data?.invitations) });
  // The AI budget composed next to the organization's metadata (AI-D4): its limit and this month's use.
  const budget = useQuery({ queryKey: [...accountKey, 'ops', 'organization', id, 'ai-budget'], queryFn: () => api<AiBudgetView>(`${base}/ai-budget`), staleTime: 0 });
  const [amount, setAmount] = useState('');
  const [amountInvalid, setAmountInvalid] = useState(false);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: [...accountKey, 'ops'] });

  const EMPTY = { displayName: '', email: '', locale: '' as const };
  const [form, setForm] = useState<{ displayName: string; email: string; locale: '' | Locale }>(EMPTY);
  const [invalid, setInvalid] = useState(new Set<string>());
  // The member looked for, by email, and the name being corrected.
  const [wanted, setWanted] = useState('');
  const [wantedInvalid, setWantedInvalid] = useState(false);
  // Kept while it is read again after a command, so its buttons do not go from under the focus.
  const [member, setMember] = useState<OperatorMember>();
  const found = useMutation({
    mutationFn: (email: string) => api<OperatorMember>(`${base}/members/find`, { method: 'POST', body: { email } }),
    onSuccess: setMember,
    onError: () => setMember(undefined),
  });
  const [newName, setNewName] = useState('');
  const [newNameInvalid, setNewNameInvalid] = useState(false);
  // Kept as a choice of text, so it follows a change of language.
  type Sent = { text: 'sent' | 'resent' | 'revoked'; id: string; email: string };
  const [notice, setNotice] = useState<Sent | { text: 'done' | 'unchanged' | 'unlocked' | 'notLocked' | 'mfaWasReset' | 'renamed' | 'budgetChanged' }>();
  const invite = useMutation({
    mutationFn: (body: AdminInvitationRequest) => api<{ id: string }>(`${base}/invitations`, { method: 'POST', body }),
    onSuccess: ({ id: invitation }) => {
      setNotice({ text: 'sent', id: invitation, email: form.email.trim() });
      setForm(EMPTY);
      refresh();
    },
  });
  const act = useMutation({
    mutationFn: ({ invitation, command }: { invitation: string; email: string; command: 'resend' | 'revoke' }) =>
      api<CommandResponse>(`${base}/invitations/${invitation}/${command}`, { method: 'POST' }),
    onSuccess: (_, { invitation, email, command }) => {
      setNotice({ text: command === 'resend' ? 'resent' : 'revoked', id: invitation, email });
      refresh();
    },
  });
  type Pending = { kind: 'suspend' | 'reactivate' | 'budget' } | { kind: 'unlock' | 'resetMfa' | 'rename'; member: OperatorMember };
  const [pending, setPending] = useState<Pending>();

  if (!detail.data) return <ReadPending query={detail} />;
  const org = detail.data;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setNotice(undefined);
    const checked = validate(adminInvitationRequest, { displayName: form.displayName, email: form.email, ...(form.locale ? { locale: form.locale } : {}) });
    setInvalid(checked.ok ? new Set() : checked.fields);
    if (checked.ok) invite.mutate(checked.data);
    else focusFirstInvalid(event.currentTarget);
  }

  function find(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setNotice(undefined);
    const checked = validate(memberLookupRequest, { email: wanted });
    setWantedInvalid(!checked.ok);
    if (checked.ok) found.mutate(checked.data.email);
    else focusFirstInvalid(event.currentTarget);
  }

  // The operator's audited commands: the organization's status, and a member's account (IDN-D10:
  // unlock, reset the MFA when the TOTP is lost, or correct the name), each with its reason, which
  // only this organization's trail gets.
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
    if (!('member' in p)) {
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
    const { member: target, kind } = p;
    const post = <T,>(path: string, body: object) => api<T>(`/api/ops/identity/users/${target.userId}/${path}`, { method: 'POST', body: { ...body, organizationId: org.id } });
    const scope = fill(t.reasonScope, { organization: org.name });
    const done = (text: 'unlocked' | 'notLocked' | 'mfaWasReset' | 'renamed' | 'unchanged') => {
      setNotice({ text });
      refresh();
      // The member found above keeps its place, with what changed.
      if (p.member.userId === member?.userId) found.mutate(p.member.email);
    };
    if (kind === 'rename') {
      return {
        title: fill(t.renameTitle, { name: target.displayName }),
        text: `${t.renameText} ${scope}`,
        submit: t.rename,
        reason: true,
        extra: (
          <Field label={m.app.invitations.name} error={newNameInvalid ? m.auth.fields.displayName : undefined}>
            {(c) => <Input {...c} autoComplete="off" value={newName} onChange={(e) => setNewName(e.target.value)} />}
          </Field>
        ),
        valid: () => {
          const ok = displayName.safeParse(newName).success;
          setNewNameInvalid(!ok);
          return ok;
        },
        run: (reason) => post<CommandResponse>('name', { displayName: newName, reason }),
        onDone: (result) => done((result as CommandResponse).status === 'unchanged' ? 'unchanged' : 'renamed'),
      };
    }
    const unlock = kind === 'unlock';
    return {
      title: fill(unlock ? t.unlockTitle : t.resetMfaTitle, { name: target.displayName }),
      text: `${unlock ? t.unlockText : t.resetMfaText} ${scope}`,
      submit: unlock ? t.unlock : t.resetMfa,
      destructive: !unlock,
      reason: true,
      run: (reason) => post<OperatorCommandResponse>(unlock ? 'unlock' : 'mfa/reset', { reason }),
      onDone: (result) => {
        const status = (result as OperatorCommandResponse).status;
        done(status === 'unlocked' ? 'unlocked' : status === 'not_locked' ? 'notLocked' : 'mfaWasReset');
      },
    };
  }
  const open = (kind: 'unlock' | 'resetMfa' | 'rename', of: OperatorMember) => {
    setNotice(undefined);
    setNewName(of.displayName);
    setNewNameInvalid(false);
    setPending({ kind, member: of });
  };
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
          {'id' in notice ? (
            <InvitationNotice notice={notice} items={org.invitations} />
          ) : (
            <FormMessage tone="success">{notice.text === 'done' || notice.text === 'unchanged' ? m.app.members[notice.text] : t[notice.text]}</FormMessage>
          )}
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
              <MemberRow key={admin.userId} member={admin} onCommand={open} />
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="find-member" className="mt-8">
        <h2 id="find-member" className="text-base font-semibold">
          {t.findTitle}
        </h2>
        <p className="mt-1 max-w-[38rem] text-sm text-muted-foreground">{t.findText}</p>
        <Form pending={found.isPending} onSubmit={find} className="mt-3 flex flex-wrap items-start gap-3">
          <Field label={t.findEmail} error={wantedInvalid ? m.auth.fields.email : undefined}>
            {(c) => <Input {...c} type="email" autoComplete="off" className="w-72" value={wanted} onChange={(e) => setWanted(e.target.value)} />}
          </Field>
          <Button type="submit" variant="outline" className="mt-7">
            {t.find}
          </Button>
        </Form>
        <div role="status" className="mt-3">
          {found.error ? (
            <p className="text-sm text-danger">{isApiError(found.error, 404) ? t.memberNotFound : errorText(m, found.error)}</p>
          ) : (
            member && (
              <ul className="rounded-lg border bg-card">
                <MemberRow member={member} onCommand={open} />
              </ul>
            )
          )}
        </div>
      </section>

      {org.status === 'pending_admin' && (
        <section aria-labelledby="invite-admin" className="mt-10 rounded-lg border bg-card p-5 sm:p-6">
          <h2 id="invite-admin" className="text-base font-semibold">
            {t.inviteTitle}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">{t.inviteText}</p>
          <Form pending={invite.isPending} onSubmit={submit} className="mt-4 grid max-w-xl gap-5">
            {invite.error && <FormMessage tone="error">{errorText(m, invite.error)}</FormMessage>}
            <Field label={m.app.invitations.name} hint={m.app.invitations.nameHint} error={invalid.has('displayName') ? m.auth.fields.displayName : undefined}>
              {(c) => <Input {...c} autoComplete="off" value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />}
            </Field>
            <Field label={m.app.invitations.email} error={invalid.has('email') ? m.auth.fields.email : undefined}>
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
                    act.mutate({ invitation: invitation.id, email: invitation.email, command });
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

/** A member with the operator's commands on their account. */
function MemberRow({ member, onCommand }: { member: OperatorMember; onCommand: (kind: 'unlock' | 'resetMfa' | 'rename', member: OperatorMember) => void }) {
  const m = useMessages();
  const t = m.ops;
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
      <span>
        <span className="flex flex-wrap items-center gap-2 font-medium">
          {member.displayName}
          {member.accountStatus !== 'active' && <Badge variant={member.accountStatus === 'locked' ? 'danger' : 'neutral'}>{m.app.members.accountStatus[member.accountStatus]}</Badge>}
        </span>
        <span className="block text-xs break-all text-muted-foreground">{member.email}</span>
      </span>
      <span className="flex flex-wrap gap-2">
        {/* Unlocking applies to a locked account only; the others are the rarer, secondary steps. */}
        {(['unlock', 'resetMfa', 'rename'] as const)
          .filter((kind) => kind !== 'unlock' || member.accountStatus === 'locked')
          .map((kind) => (
            <Button key={kind} variant="outline" size="sm" aria-label={`${t[kind]}: ${member.displayName}`} onClick={() => onCommand(kind, member)}>
              {t[kind]}
            </Button>
          ))}
      </span>
    </li>
  );
}
