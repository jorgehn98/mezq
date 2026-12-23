import { LOCALES } from '@mezq/contracts';
import { holdsAny, invitationRequest, ORG_ADMINS, type CommandResponse, type InvitationStatus, type InvitationView, type Page, type Role } from '@mezq/contracts/orgs';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Form } from '~/components/form';
import { PageHeader } from '~/components/page-header';
import { Button } from '~/components/ui/button';
import { Input, NativeSelect } from '~/components/ui/input';
import { LOCALE_NAMES, useLocale, useMessages, type Locale } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { api, ApiError, query } from '../api.ts';
import { errorText } from '../errors.ts';
import { validate } from '../forms.ts';
import { RefreshFailed } from '../load-error.tsx';
import { LoadMore } from '../load-more.tsx';
import { useOrganization } from './context.ts';
import { PageError, ReadPending } from './page-error.tsx';
import { InvitationNotice, InvitationTable, mailPoll } from './invitation-table.tsx';
import { RoleChoice } from './roles.tsx';

const STATUSES: InvitationStatus[] = ['pending', 'expired', 'accepted', 'revoked'];

/** `/app/o/:slug/invitations`: the administrator invites people and follows, resends or revokes invitations. */
export default function Invitations() {
  const m = useMessages();
  const t = m.app.invitations;
  const locale = useLocale();
  const org = useOrganization();
  const queryClient = useQueryClient();
  const base = `/api/orgs/${org.slug}/invitations`;
  const allowed = holdsAny(org.roles, ORG_ADMINS);

  const accountKey = useAccountKey();
  const [status, setStatus] = useState<string>('');
  const list = useInfiniteQuery({
    queryKey: [...accountKey, 'org', org.slug, 'invitations', status],
    queryFn: ({ pageParam }) => api<Page<InvitationView>>(`${base}${query({ status, cursor: pageParam, limit: 50 })}`, { poll: true }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: allowed,
    // Its own refreshes are no activity (IDN-D4): the read is sent as a poll.
    refetchInterval: (q) => mailPoll(q.state.data?.pages.flatMap((p) => p.items)),
  });

  const EMPTY = { displayName: '', email: '', roles: [], locale: '' as const };
  const [form, setForm] = useState<{ displayName: string; email: string; roles: Role[]; locale: '' | Locale }>(EMPTY);
  const [invalid, setInvalid] = useState(new Set<string>());
  // Kept as a choice of text, so it follows a change of language.
  const [notice, setNotice] = useState<{ text: 'sent' | 'resent' | 'revoked'; id: string; email: string }>();
  const refresh = () => void queryClient.invalidateQueries({ queryKey: [...accountKey, 'org', org.slug, 'invitations'] });
  const invite = useMutation({
    mutationFn: (body: unknown) => api<{ id: string }>(base, { method: 'POST', body }),
    onSuccess: ({ id }) => {
      setNotice({ text: 'sent', id, email: form.email.trim() });
      setForm(EMPTY);
      refresh();
    },
  });
  const act = useMutation({
    mutationFn: ({ id, command }: { id: string; email: string; command: 'resend' | 'revoke' }) => api<CommandResponse>(`${base}/${id}/${command}`, { method: 'POST' }),
    onSuccess: (_, { id, email, command }) => {
      setNotice({ text: command === 'resend' ? 'resent' : 'revoked', id, email });
      refresh();
    },
  });

  if (!allowed) return <PageError error={new ApiError(403, 'forbidden')} />;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setNotice(undefined);
    const checked = validate(invitationRequest, { displayName: form.displayName, email: form.email, roles: form.roles, ...(form.locale ? { locale: form.locale } : {}) });
    setInvalid(checked.ok ? new Set() : checked.fields);
    if (checked.ok) invite.mutate(checked.data);
    else focusFirstInvalid(event.currentTarget);
  }

  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <>
      <PageHeader title={t.title} description={t.description} />

      <section aria-labelledby="invite-title" className="mt-8 rounded-lg border bg-card p-5 sm:p-6">
        <h2 id="invite-title" className="text-base font-semibold">
          {t.newTitle}
        </h2>
        <Form pending={invite.isPending} onSubmit={submit} className="mt-4 grid max-w-xl gap-5">
          {invite.error && <FormMessage tone="error">{errorText(m, invite.error)}</FormMessage>}
          <Field label={t.name} hint={t.nameHint} error={invalid.has('displayName') ? m.auth.fields.displayName : undefined}>
            {(control) => <Input {...control} autoComplete="off" value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />}
          </Field>
          <Field label={t.email} error={invalid.has('email') ? m.auth.fields.email : undefined}>
            {(control) => <Input {...control} type="email" autoComplete="off" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />}
          </Field>
          <RoleChoice value={form.roles} onChange={(roles) => setForm({ ...form, roles })} error={invalid.has('roles') ? m.auth.fields.roles : undefined} />
          <Field label={t.locale}>
            {(control) => (
              <NativeSelect {...control} className="w-56" value={form.locale} onChange={(e) => setForm({ ...form, locale: e.target.value as '' | Locale })}>
                <option value="">{t.localeDefault}</option>
                {LOCALES.map((l) => (
                  <option key={l} value={l}>
                    {LOCALE_NAMES[l]}
                  </option>
                ))}
              </NativeSelect>
            )}
          </Field>
          <Button type="submit" className="justify-self-start">
            {t.send}
          </Button>
        </Form>
      </section>

      <section aria-labelledby="sent-title" className="mt-10 grid gap-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <h2 id="sent-title" className="text-base font-semibold">
            {t.listTitle}
          </h2>
          <label className="grid gap-1.5 text-sm font-medium">
            {t.status}
            <NativeSelect className="w-44" value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">{m.app.all}</option>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {t.statuses[s]}
                </option>
              ))}
            </NativeSelect>
          </label>
        </div>
        {notice && <InvitationNotice notice={notice} items={items} />}
        {act.error && <FormMessage tone="error">{errorText(m, act.error)}</FormMessage>}
        <RefreshFailed query={list} />
        {!list.data ? (
          <ReadPending section query={list} />
        ) : items.length === 0 ? (
          <p className="rounded-lg border border-dashed px-6 py-10 text-center text-sm text-muted-foreground">{t.empty}</p>
        ) : (
          <InvitationTable
            items={items}
            locale={locale}
            busy={act.isPending}
            onAction={({ id, email }, command) => {
              setNotice(undefined);
              act.mutate({ id, email, command });
            }}
          />
        )}
        {list.data && <LoadMore query={list} shown={items.length} total={list.data.pages[0]?.total ?? 0} />}
      </section>
    </>
  );
}
