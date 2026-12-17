import { LOCALES } from '@mezq/contracts';
import { createOrganizationRequest, organizationsQuery, type CreateOrganizationRequest, type OperatorOrganization, type OrganizationStatus, type Page } from '@mezq/contracts/orgs';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { ContentSkeleton } from '~/components/page-skeleton';
import { PageHeader } from '~/components/page-header';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { Input, NativeSelect } from '~/components/ui/input';
import { LOCALE_NAMES, useLocale, useMessages, type Locale } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { api, query } from '../api.ts';
import { errorText } from '../errors.ts';
import { formatDateTime } from '../format.ts';
import { validate } from '../forms.ts';
import { LoadMore } from '../load-more.tsx';
import { PageError } from '../org/page-error.tsx';
import { organizationBadge } from './status.ts';

const STATUSES: OrganizationStatus[] = ['pending_admin', 'active', 'suspended'];

/** `/app/ops`: the platform operator's organizations (ORG-D8), metadata only, and the form that creates one. */
export default function OperatorOrganizations() {
  const m = useMessages();
  const t = m.ops;
  const locale = useLocale();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const accountKey = useAccountKey();
  const [draft, setDraft] = useState({ q: '', status: '' });
  const [filters, setFilters] = useState<{ q?: string; status?: string }>({});
  const [searchInvalid, setSearchInvalid] = useState(false);
  const list = useInfiniteQuery({
    queryKey: [...accountKey, 'ops', 'organizations', filters],
    queryFn: ({ pageParam }) => api<Page<OperatorOrganization>>(`/api/ops/organizations${query({ ...filters, cursor: pageParam, limit: 50 })}`),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

  const [form, setForm] = useState<{ slug: string; name: string; defaultLocale: Locale }>({ slug: '', name: '', defaultLocale: locale });
  const [invalid, setInvalid] = useState(new Set<string>());
  const create = useMutation({
    mutationFn: (body: CreateOrganizationRequest) => api<{ id: string }>('/api/ops/organizations', { method: 'POST', body }),
    onSuccess: ({ id }) => {
      void queryClient.invalidateQueries({ queryKey: [...accountKey, 'ops', 'organizations'] });
      void navigate(`/app/ops/${id}`);
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const checked = validate(createOrganizationRequest, form);
    setInvalid(checked.ok ? new Set() : checked.fields);
    if (checked.ok) create.mutate(checked.data);
    else focusFirstInvalid(event.currentTarget);
  }

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const candidate = { q: draft.q.trim() || undefined, status: draft.status || undefined };
    // The same query schema the API applies: an invalid search asks for nothing.
    const checked = validate(organizationsQuery, candidate);
    setSearchInvalid(!checked.ok);
    if (checked.ok) setFilters(candidate);
    else focusFirstInvalid(event.currentTarget);
  }

  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <>
      <PageHeader title={t.title} description={t.description} />

      <section aria-labelledby="new-org" className="mt-8 rounded-lg border bg-card p-5 sm:p-6">
        <h2 id="new-org" className="text-base font-semibold">
          {t.newTitle}
        </h2>
        <form noValidate onSubmit={submit} className="mt-4 grid max-w-xl gap-5">
          {create.error && <FormMessage tone="error">{errorText(m, create.error)}</FormMessage>}
          <Field label={t.name} error={invalid.has('name') ? m.auth.fields.name : undefined}>
            {(c) => <Input {...c} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />}
          </Field>
          <Field label={t.slug} hint={t.slugHint} error={invalid.has('slug') ? m.auth.fields.slug : undefined}>
            {(c) => <Input {...c} className="font-mono" autoCapitalize="none" spellCheck={false} value={form.slug} onChange={(e) => setForm({ ...form, slug: e.target.value })} />}
          </Field>
          <Field label={t.defaultLocale}>
            {(c) => (
              <NativeSelect {...c} className="w-48" value={form.defaultLocale} onChange={(e) => setForm({ ...form, defaultLocale: e.target.value as Locale })}>
                {LOCALES.map((l) => (
                  <option key={l} value={l}>
                    {LOCALE_NAMES[l]}
                  </option>
                ))}
              </NativeSelect>
            )}
          </Field>
          <Button type="submit" className="justify-self-start" disabled={create.isPending}>
            {t.create}
          </Button>
        </form>
      </section>

      <section aria-label={t.title} className="mt-10 grid gap-4">
        <form role="search" noValidate onSubmit={search} className="flex flex-wrap items-start gap-3">
          <Field label={t.search} error={searchInvalid ? m.auth.fields.search : undefined}>
            {(c) => <Input {...c} type="search" className="w-64" value={draft.q} onChange={(e) => setDraft({ ...draft, q: e.target.value })} />}
          </Field>
          <label className="grid gap-1.5 text-sm font-medium">
            {t.status}
            <NativeSelect className="w-56" value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value })}>
              <option value="">{m.app.all}</option>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {t.statuses[s]}
                </option>
              ))}
            </NativeSelect>
          </label>
          <Button type="submit" variant="outline" className="mt-7">
            {m.app.filter}
          </Button>
        </form>

        {list.isPending ? (
          <ContentSkeleton />
        ) : list.error ? (
          <PageError error={list.error} onRetry={() => void list.refetch()} />
        ) : items.length === 0 ? (
          <p className="rounded-lg border border-dashed px-6 py-10 text-center text-sm text-muted-foreground">{t.empty}</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border bg-card">
            <table className="w-full text-left text-sm">
              <thead className="border-b text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.name}</th>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.status}</th>
                  <th scope="col" className="px-4 py-2.5 text-right font-medium">{t.members}</th>
                  <th scope="col" className="px-4 py-2.5 text-right font-medium">{t.admins}</th>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.created}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {items.map((org) => (
                  <tr key={org.id}>
                    <td className="px-4 py-3">
                      <Link to={`/app/ops/${org.id}`} className="font-medium text-link underline-offset-4 hover:underline">
                        {org.name}
                      </Link>
                      <span className="block font-mono text-xs text-muted-foreground">{org.slug}</span>
                    </td>
                    <td className="px-4 py-3">
                      <Badge variant={organizationBadge(org.status)}>{t.statuses[org.status]}</Badge>
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums">{org.activeMembers}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{org.activeAdmins}</td>
                    <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">{formatDateTime(locale, org.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {list.data && <LoadMore query={list} shown={items.length} total={list.data.pages[0]?.total ?? 0} />}
      </section>
    </>
  );
}
