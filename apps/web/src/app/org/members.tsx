import { holdsAny, membersQuery, ORG_ADMINS, ORG_READERS, ROLES, rolesChangeRequest, type CommandResponse, type MemberView, type Page, type Role } from '@mezq/contracts/orgs';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Download, MoreHorizontal } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { PageHeader } from '~/components/page-header';
import { Badge } from '~/components/ui/badge';
import { Button, buttonVariants } from '~/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '~/components/ui/dropdown-menu';
import { Input, NativeSelect } from '~/components/ui/input';
import { fill, useLocale, useMessages } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { api, ApiError, download, query } from '../api.ts';
import { errorText } from '../errors.ts';
import { CommandDialog, type Command } from '../command-dialog.tsx';
import { formatDateTime } from '../format.ts';
import { validate } from '../forms.ts';
import { RefreshFailed } from '../load-error.tsx';
import { LoadMore } from '../load-more.tsx';
import { useOrganization } from './context.ts';
import { PageError, ReadPending } from './page-error.tsx';
import { RoleBadges, RoleChoice } from './roles.tsx';

type Filters = { q?: string; status?: string; role?: string };
type Action = { kind: 'roles' | 'deactivate' | 'unlock'; member: MemberView };

/** `/app/o/:slug/members`: administrators and auditors read; administrators also run the commands. */
export default function Members() {
  const m = useMessages();
  const t = m.app.members;
  const locale = useLocale();
  const org = useOrganization();
  const queryClient = useQueryClient();
  const base = `/api/orgs/${org.slug}`;
  const canRead = holdsAny(org.roles, ORG_READERS);
  const canCommand = holdsAny(org.roles, ORG_ADMINS);

  const accountKey = useAccountKey();
  const [draft, setDraft] = useState<Filters>({ status: 'active' });
  const [filters, setFilters] = useState<Filters>({ status: 'active' });
  const [searchInvalid, setSearchInvalid] = useState(false);
  const members = useInfiniteQuery({
    queryKey: [...accountKey, 'org', org.slug, 'members', filters],
    queryFn: ({ pageParam }) => api<Page<MemberView>>(`${base}/members${query({ ...filters, cursor: pageParam, limit: 50 })}`),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: canRead,
  });

  const [action, setAction] = useState<Action>();
  const [roles, setRoles] = useState<Role[]>([]);
  const [rolesInvalid, setRolesInvalid] = useState(false);
  // Kept as a choice of text, so it follows a change of language.
  const [notice, setNotice] = useState<'done' | 'unchanged'>();
  const report = useMutation({ mutationFn: () => download(`${base}/members/report.csv`, `users-and-roles-${org.slug}.csv`) });

  if (!canRead) return <PageError error={new ApiError(403, 'forbidden')} />;

  function command(a: Action): Command {
    const name = a.member.displayName;
    const done = (result: unknown) => {
      setNotice((result as CommandResponse).status === 'unchanged' ? 'unchanged' : 'done');
      void queryClient.invalidateQueries({ queryKey: [...accountKey, 'org', org.slug] });
      // The change may be the administrator's own: the navigation and the switcher follow the new roles.
      void queryClient.invalidateQueries({ queryKey: [...accountKey, 'orgs'] });
    };
    const post = (path: string, body: unknown) => api<CommandResponse>(`${base}/members/${a.member.userId}/${path}`, { method: 'POST', body });
    if (a.kind === 'roles') {
      return {
        title: fill(t.changeRolesTitle, { name }),
        text: a.member.roles.includes('org_admin') ? t.revokesInvitations : m.app.rolesHint,
        submit: t.changeRoles,
        reason: true,
        extra: <RoleChoice value={roles} onChange={setRoles} error={rolesInvalid ? m.auth.fields.roles : undefined} />,
        valid: () => {
          const ok = validate(rolesChangeRequest, { roles, reason: 'x' }).ok;
          setRolesInvalid(!ok);
          return ok;
        },
        run: (reason) => post('roles', { roles, reason }),
        onDone: done,
      };
    }
    if (a.kind === 'unlock') {
      return { title: fill(t.unlockTitle, { name }), text: t.unlockText, submit: t.unlock, reason: true, run: (reason) => post('unlock', { reason }), onDone: done };
    }
    return { title: fill(t.deactivateTitle, { name }), text: a.member.roles.includes('org_admin') ? `${t.deactivateText} ${t.revokesInvitations}` : t.deactivateText, submit: t.deactivate, destructive: true, reason: true, run: (reason) => post('deactivate', { reason }), onDone: done };
  }

  function open(a: Action) {
    setNotice(undefined);
    setRoles([...a.member.roles]);
    setRolesInvalid(false);
    setAction(a);
  }

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const candidate = { ...draft, q: draft.q?.trim() || undefined };
    // The same query schema the API applies: an invalid search asks for nothing.
    const checked = validate(membersQuery, candidate);
    setSearchInvalid(!checked.ok);
    if (checked.ok) setFilters(candidate);
    else focusFirstInvalid(event.currentTarget);
  }

  const items = members.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <>
      <PageHeader
        title={t.title}
        description={t.description}
        actions={
          <Button variant="outline" disabled={report.isPending} onClick={() => report.mutate()}>
            <Download aria-hidden data-icon="inline-start" />
            {t.report}
          </Button>
        }
      />
      {report.error && (
        <div className="mt-6">
          <FormMessage tone="error">{`${m.app.downloadFailed} ${errorText(m, report.error)}`}</FormMessage>
        </div>
      )}
      <form role="search" noValidate onSubmit={apply} className="mt-6 flex flex-wrap items-start gap-3">
        <Field label={t.search} error={searchInvalid ? m.auth.fields.search : undefined}>
          {(c) => <Input {...c} type="search" className="w-64" value={draft.q ?? ''} onChange={(e) => setDraft({ ...draft, q: e.target.value })} />}
        </Field>
        <label className="grid gap-1.5 text-sm font-medium">
          {t.status}
          <NativeSelect className="w-40" value={draft.status ?? ''} onChange={(e) => setDraft({ ...draft, status: e.target.value || undefined })}>
            <option value="">{m.app.all}</option>
            <option value="active">{t.membership.active}</option>
            <option value="deactivated">{t.membership.deactivated}</option>
          </NativeSelect>
        </label>
        <label className="grid gap-1.5 text-sm font-medium">
          {t.role}
          <NativeSelect className="w-44" value={draft.role ?? ''} onChange={(e) => setDraft({ ...draft, role: e.target.value || undefined })}>
            <option value="">{m.app.all}</option>
            {ROLES.map((role) => (
              <option key={role} value={role}>
                {m.app.roles[role]}
              </option>
            ))}
          </NativeSelect>
        </label>
        <Button type="submit" variant="outline" className="mt-7">
          {m.app.filter}
        </Button>
      </form>

      <div className="mt-6 grid gap-4">
        {notice && <FormMessage tone="success">{t[notice]}</FormMessage>}
        <RefreshFailed query={members} />
        {!members.data ? (
          <ReadPending section query={members} />
        ) : items.length === 0 ? (
          <p className="rounded-lg border border-dashed px-6 py-10 text-center text-sm text-muted-foreground">{t.empty}</p>
        ) : (
          <div className="relative overflow-x-auto rounded-lg border bg-card">
            <table className="w-full text-left text-sm">
              <thead className="border-b text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.name}</th>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.roles}</th>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.account}</th>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.status}</th>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.since}</th>
                  {canCommand && (
                    <th scope="col" className="px-4 py-2.5 font-medium">
                      <span className="sr-only">{m.app.actions}</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y">
                {items.map((member) => (
                  <tr key={member.userId}>
                    <td className="px-4 py-3">
                      <span className="block font-medium">{member.displayName}</span>
                      <span className="block text-xs break-all text-muted-foreground">{member.email}</span>
                    </td>
                    <td className="px-4 py-3">
                      <RoleBadges roles={member.roles} />
                    </td>
                    <td className="px-4 py-3">
                      <Badge variant={member.accountStatus === 'active' ? 'success' : member.accountStatus === 'locked' ? 'danger' : 'neutral'}>
                        {t.accountStatus[member.accountStatus]}
                      </Badge>
                    </td>
                    <td className="px-4 py-3">
                      <Badge variant={member.status === 'active' ? 'success' : 'neutral'}>{t.membership[member.status]}</Badge>
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">{formatDateTime(locale, member.activeSince)}</td>
                    {canCommand && (
                      <td className="px-4 py-3 text-right">
                        {member.status === 'active' && (
                          <DropdownMenu>
                            <DropdownMenuTrigger
                              aria-label={`${m.app.actions}: ${member.displayName}`}
                              title={m.app.actions}
                              className={buttonVariants({ variant: 'ghost', size: 'icon' })}
                            >
                              <MoreHorizontal aria-hidden />
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-48">
                              {member.accountStatus === 'locked' && <DropdownMenuItem onClick={() => open({ kind: 'unlock', member })}>{t.unlock}</DropdownMenuItem>}
                              <DropdownMenuItem onClick={() => open({ kind: 'roles', member })}>{t.changeRoles}</DropdownMenuItem>
                              <DropdownMenuItem variant="destructive" onClick={() => open({ kind: 'deactivate', member })}>
                                {t.deactivate}
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {members.data && <LoadMore query={members} shown={items.length} total={members.data.pages[0]?.total ?? 0} />}
      </div>
      <CommandDialog command={action && command(action)} onClose={() => setAction(undefined)} />
    </>
  );
}
