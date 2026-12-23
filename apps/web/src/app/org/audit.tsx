import { AUDIT_ACTOR_ROLES, auditExportQuery, auditQuery, holdsAny, membersQuery, ORG_ADMINS, ORG_READERS, type AuditEventPage, type AuditEventView, type MemberView, type Page } from '@mezq/contracts/orgs';
import { useInfiniteQuery, useMutation } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Form } from '~/components/form';
import { PageHeader } from '~/components/page-header';
import { Button } from '~/components/ui/button';
import { Input, NativeSelect } from '~/components/ui/input';
import { fill, useLocale, useMessages, type Messages } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { api, ApiError, download, query } from '../api.ts';
import { errorText } from '../errors.ts';
import { formatDateTime, shortEmail, utcInstant } from '../format.ts';
import { badDates, validate } from '../forms.ts';
import { RefreshFailed } from '../load-error.tsx';
import { LoadMore } from '../load-more.tsx';
import { useOrganization } from './context.ts';
import { PageError, ReadPending } from './page-error.tsx';
import { exportRange, MAX_EXPORT } from './export-range.ts';


type Draft = { action: string; actor: string; actorRole: string; objectType: string; objectId: string; from: string; to: string };
const EMPTY: Draft = { action: '', actor: '', actorRole: '', objectType: '', objectId: '', from: '', to: '' };

/** A datetime-local value, read as UTC like the times of the trail, as the ISO instant the API filters by; undefined when empty. */
function toInstant(value: string): string | undefined {
  if (!value) return undefined;
  const date = new Date(`${value}Z`);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

/** What QA reads for an action: its label from the catalog, or the code itself for one it does not know. */
const actionLabel = (m: Messages, action: string) => (m.app.audit.actions as Record<string, string>)[action] ?? action;

/** `/app/o/:slug/audit`: the organization's chained audit trail (AUD-D5), its filters and its export (AUD-D6). */
export default function Audit() {
  const m = useMessages();
  const t = m.app.audit;
  const org = useOrganization();
  const accountKey = useAccountKey();
  const base = `/api/orgs/${org.slug}/audit`;
  const allowed = holdsAny(org.roles, ORG_READERS);

  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [filters, setFilters] = useState<Record<string, string | undefined>>({});
  const [invalid, setInvalid] = useState<{ objectId?: true; dates?: true; bad?: readonly string[] }>({});
  // The filters' date controls are drawn again when they are cleared: one may hold what is no date.
  const [formKey, setFormKey] = useState(0);
  const events = useInfiniteQuery({
    queryKey: [...accountKey, 'org', org.slug, 'audit', filters],
    queryFn: ({ pageParam }) => api<AuditEventPage>(`${base}${query({ ...filters, cursor: pageParam, limit: 50 })}`),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: allowed,
  });

  // The newest position of the stream, from the unfiltered first page (always the first one read),
  // sets the export's default range; it is kept while filters narrow the list.
  const unfilteredHead = Object.values(filters).every((v) => v === undefined) ? events.data?.pages[0]?.items[0]?.seq : undefined;
  const [head, setHead] = useState<number>();
  if (unfilteredHead !== undefined && unfilteredHead !== head) setHead(unfilteredHead);
  const [exportForm, setExportForm] = useState({ format: 'csv', fromSeq: '', toSeq: '' });
  const [exportInvalid, setExportInvalid] = useState(new Set<string>());
  const exported = useMutation({
    mutationFn: (values: { format: string; fromSeq?: string; toSeq?: string }) =>
      download(`${base}/export${query(values)}`, `audit-${org.slug}.${values.format}`),
  });

  if (!allowed) return <PageError error={new ApiError(403, 'forbidden')} />;

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const candidate = {
      action: draft.action || undefined,
      actor: draft.actor || undefined,
      actorRole: draft.actorRole || undefined,
      objectType: draft.objectType || undefined,
      objectId: draft.objectId.trim() || undefined,
      from: toInstant(draft.from),
      to: toInstant(draft.to),
    };
    const checked = validate(auditQuery, candidate);
    const fields = checked.ok ? new Set<string>() : checked.fields;
    // "From" must come before "To": the error belongs to the dates, not to another field.
    if (candidate.from && candidate.to && candidate.from >= candidate.to) fields.add('from');
    const bad = badDates(event.currentTarget).map((input) => input.name);
    const next = {
      bad,
      ...(fields.has('objectId') ? { objectId: true as const } : {}),
      ...(fields.has('from') || fields.has('to') ? { dates: true as const } : {}),
    };
    setInvalid(next);
    if (fields.size === 0 && bad.length === 0) setFilters(candidate);
    else focusFirstInvalid(event.currentTarget);
  }

  function submitExport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = { format: exportForm.format, ...exportRange(exportForm.fromSeq, exportForm.toSeq, head) };
    const checked = validate(auditExportQuery, values);
    const fields = checked.ok ? new Set<string>() : checked.fields;
    // The server refuses more than MAX_EXPORT events: say so here, before asking.
    if (checked.ok && (checked.data.toSeq ?? head ?? 0) - checked.data.fromSeq + 1 > MAX_EXPORT) fields.add('range');
    setExportInvalid(fields);
    if (fields.size === 0) exported.mutate(values);
    else focusFirstInvalid(event.currentTarget);
  }

  const items = events.data?.pages.flatMap((p) => p.items) ?? [];
  // What the loaded events themselves say: the name of each actor, the email each invitation was
  // created for and the file name of each version, from when its upload began (their events' new values), to name
  // accounts, invitations and versions instead of showing ids.
  const names = new Map<string, string>();
  for (const e of items) {
    if (e.actor.userId && e.actor.name) names.set(e.actor.userId, e.actor.name);
    const label = e.action === 'organizations.invitation.created' ? e.newValues?.email : e.action === 'documents.version.created' || e.action === 'documents.version.uploaded' ? e.newValues?.file_name : undefined;
    if (e.object.id && typeof label === 'string') names.set(e.object.id, label);
  }
  const text = (key: keyof Draft) => ({ value: draft[key], onChange: (e: { target: { value: string } }) => setDraft({ ...draft, [key]: e.target.value }) });
  return (
    <>
      <PageHeader title={t.title} description={t.description} />

      <form role="search" noValidate onSubmit={apply} className="mt-6 grid gap-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <Field label={t.action}>
            {(c) => (
              <NativeSelect {...c} {...text('action')}>
                <option value="">{t.anyAction}</option>
                {Object.entries(t.actions).map(([code, label]) => (
                  <option key={code} value={code}>
                    {label}
                  </option>
                ))}
              </NativeSelect>
            )}
          </Field>
          <PersonFilter slug={org.slug} value={draft.actor} onChange={(actor) => setDraft({ ...draft, actor })} />
          <Field label={t.actorRole}>
            {(c) => (
              <NativeSelect {...c} {...text('actorRole')}>
                <option value="">{t.anyActorRole}</option>
                {AUDIT_ACTOR_ROLES.map((role) => (
                  <option key={role} value={role}>
                    {t.actorRoles[role]}
                  </option>
                ))}
              </NativeSelect>
            )}
          </Field>
          <Field label={t.objectType}>
            {(c) => (
              <NativeSelect {...c} {...text('objectType')}>
                <option value="">{t.anyObject}</option>
                {Object.entries(t.objectTypes).map(([type, label]) => (
                  <option key={type} value={type}>
                    {label}
                  </option>
                ))}
              </NativeSelect>
            )}
          </Field>
          <Field label={t.objectId} error={invalid.objectId ? t.invalidObjectId : undefined}>
            {(c) => <Input {...c} className="font-mono" {...text('objectId')} />}
          </Field>
          {(['from', 'to'] as const).map((edge) => (
            <Field key={`${edge}-${formKey}`} label={t[edge]} error={invalid.bad?.includes(edge) ? t.invalidDate : invalid.dates ? t.invalidDates : undefined}>
              {(c) => <Input {...c} type="datetime-local" name={edge} {...text(edge)} />}
            </Field>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="outline">
            {m.app.filter}
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setDraft(EMPTY);
              setFilters({});
              setInvalid({});
              setFormKey(formKey + 1);
            }}
          >
            {m.app.clearFilters}
          </Button>
        </div>
      </form>

      <div className="mt-6 grid gap-4">
        <RefreshFailed query={events} />
        {!events.data ? (
          <ReadPending section query={events} />
        ) : items.length === 0 ? (
          <p className="rounded-lg border border-dashed px-6 py-10 text-center text-sm text-muted-foreground">{t.empty}</p>
        ) : (
          <ol className="divide-y rounded-lg border bg-card">
            {items.map((event) => (
              <AuditRow key={event.id} event={event} names={names} />
            ))}
          </ol>
        )}
        {events.data && <LoadMore query={events} shown={items.length} total={events.data.pages[0]?.total ?? 0} />}
      </div>

      <section aria-labelledby="export-title" className="mt-10 rounded-lg border bg-card p-5 sm:p-6">
        <h2 id="export-title" className="text-base font-semibold">
          {t.exportTitle}
        </h2>
        <p className="mt-1 max-w-[38rem] text-sm text-muted-foreground">{t.exportText}</p>
        {/* Administration sees nothing of the library, its file names included (DOC-D7, ORG-D6). */}
        {holdsAny(org.roles, ORG_ADMINS) && <p className="mt-2 max-w-[38rem] text-sm text-muted-foreground">{t.exportWithheld}</p>}
        <Form pending={exported.isPending} onSubmit={submitExport} className="mt-4 grid gap-4">
          {exported.error && <FormMessage tone="error">{`${m.app.downloadFailed} ${errorText(m, exported.error)}`}</FormMessage>}
          <div className="flex flex-wrap items-start gap-3">
            <Field label={t.format}>
              {(c) => (
                <NativeSelect {...c} className="w-52" value={exportForm.format} onChange={(e) => setExportForm({ ...exportForm, format: e.target.value })}>
                  <option value="csv">{t.formats.csv}</option>
                  <option value="json">{t.formats.json}</option>
                </NativeSelect>
              )}
            </Field>
            <Field label={t.fromSeq} error={exportInvalid.has('fromSeq') ? m.auth.fields.seq : exportInvalid.has('range') ? t.tooLarge : undefined}>
              {(c) => (
                <Input
                  {...c}
                  className="w-36"
                  inputMode="numeric"
                  placeholder={exportRange('', exportForm.toSeq, head).fromSeq}
                  value={exportForm.fromSeq}
                  onChange={(e) => setExportForm({ ...exportForm, fromSeq: e.target.value })}
                />
              )}
            </Field>
            <Field label={t.toSeq} error={exportInvalid.has('toSeq') ? m.auth.fields.seq : undefined}>
              {(c) => (
                <Input
                  {...c}
                  className="w-36"
                  inputMode="numeric"
                  placeholder={head === undefined ? undefined : String(head)}
                  value={exportForm.toSeq}
                  onChange={(e) => setExportForm({ ...exportForm, toSeq: e.target.value })}
                />
              )}
            </Field>
            <Button type="submit" className="mt-7">
              <Download aria-hidden data-icon="inline-start" />
              {t.download}
            </Button>
          </div>
        </Form>
      </section>
    </>
  );
}

/** One event of the trail: who, what and about what, with its values and hash on request. Shared with a case's own trail. */
export function AuditRow({ event, names }: { event: AuditEventView; names: ReadonlyMap<string, string> }) {
  const m = useMessages();
  const t = m.app.audit;
  const locale = useLocale();
  const role = (t.actorRoles as Record<string, string>)[event.actor.role] ?? event.actor.role;
  const type = (t.objectTypes as Record<string, string>)[event.object.type] ?? event.object.type;
  // An account or invitation the loaded events name is shown by that name; anything else keeps its id.
  const objectName = event.object.id === null ? null : (names.get(event.object.id) ?? event.object.id);
  return (
    <li className="grid gap-2 px-4 py-3 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <span className="text-xs text-muted-foreground tabular-nums">{fill(t.seq, { seq: event.seq })}</span>
        {/* The instant as a signature's manifestation shows it (explicit UTC, to the second), with the reader's own beside. */}
        <time dateTime={event.occurredAt} className="font-mono text-xs">
          {utcInstant(event.occurredAt)}
        </time>
        <span className="text-xs text-muted-foreground">{fill(t.localTime, { time: formatDateTime(locale, event.occurredAt) })}</span>
        <span className="font-medium">{actionLabel(m, event.action)}</span>
      </div>
      <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-[auto_1fr]">
        <dt className="text-xs text-muted-foreground">{t.who}</dt>
        <dd>
          {/* The system and other actors without a name read as their role alone, not «system · system». */}
          {event.actor.name ? fill(t.actorLine, { name: event.actor.name, role }) : role.charAt(0).toLocaleUpperCase(locale) + role.slice(1)}
          {event.actor.email && <span className="block text-xs break-all text-muted-foreground">{event.actor.email}</span>}
        </dd>
        <dt className="text-xs text-muted-foreground">{t.object}</dt>
        <dd className="break-all">{objectName === null ? type : fill(t.objectLine, { type, name: objectName })}</dd>
        {event.reason && (
          <>
            <dt className="text-xs text-muted-foreground">{m.app.reason}</dt>
            <dd className="break-words">{event.reason}</dd>
          </>
        )}
      </dl>
      <details className="text-xs">
        <summary className="w-fit cursor-pointer rounded-sm text-link">{t.details}</summary>
        <dl className="mt-2 grid gap-x-6 gap-y-1 sm:grid-cols-[auto_1fr]">
          <dt className="text-muted-foreground">{t.code}</dt>
          <dd className="font-mono break-all">{event.action}</dd>
          {event.object.id && (
            <>
              <dt className="text-muted-foreground">{t.objectId}</dt>
              <dd className="font-mono break-all">{event.object.id}</dd>
            </>
          )}
          {event.sourceEventId && (
            <>
              <dt className="text-muted-foreground">{t.copied}</dt>
              <dd className="font-mono break-all">{event.sourceEventId}</dd>
            </>
          )}
          {/* An event without old or new values (a creation has no «before») leaves that row out. */}
          {event.oldValues !== null && (
            <>
              <dt className="text-muted-foreground">{t.before}</dt>
              <dd>
                <pre className="overflow-x-auto rounded-md bg-muted p-2 font-mono">{JSON.stringify(event.oldValues, null, 2)}</pre>
              </dd>
            </>
          )}
          {event.newValues !== null && (
            <>
              <dt className="text-muted-foreground">{t.after}</dt>
              <dd>
                <pre className="overflow-x-auto rounded-md bg-muted p-2 font-mono">{JSON.stringify(event.newValues, null, 2)}</pre>
              </dd>
            </>
          )}
          {event.requestId && (
            <>
              <dt className="text-muted-foreground">{t.request}</dt>
              <dd className="font-mono break-all">{event.requestId}</dd>
            </>
          )}
          <dt className="text-muted-foreground">{t.hash}</dt>
          <dd className="font-mono break-all">{event.hash}</dd>
        </dl>
      </details>
    </li>
  );
}

/**
 * "Who": the organization's members, found by name or email a page at a time (the members API's
 * search and cursor), so a large organization is not cut at a fixed number. The chosen person stays
 * listed while another search runs. Platform operations and the system have no person to choose:
 * the role filter next to it finds their events.
 */
function PersonFilter({ slug, value, onChange }: { slug: string; value: string; onChange: (actor: string) => void }) {
  const m = useMessages();
  const t = m.app.audit;
  const accountKey = useAccountKey();
  const [typed, setTyped] = useState('');
  const [term, setTerm] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setTerm(typed.trim()), 300);
    return () => clearTimeout(timer);
  }, [typed]);
  const valid = validate(membersQuery, term ? { q: term } : {}).ok;
  const people = useInfiniteQuery({
    queryKey: [...accountKey, 'org', slug, 'members', 'people', term],
    queryFn: ({ pageParam }) => api<Page<MemberView>>(`/api/orgs/${slug}/members${query({ q: term || undefined, cursor: pageParam, limit: 20 })}`),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: valid,
  });
  const [chosen, setChosen] = useState<{ id: string; label: string }>();
  const label = (p: MemberView) => `${p.displayName} · ${shortEmail(p.email)}`;
  const found = people.data?.pages.flatMap((page) => page.items) ?? [];
  const options = chosen && value === chosen.id && !found.some((p) => p.userId === chosen.id) ? [chosen, ...found.map((p) => ({ id: p.userId, label: label(p) }))] : found.map((p) => ({ id: p.userId, label: label(p) }));
  return (
    <fieldset className="grid content-start gap-1.5">
      <legend className="mb-1.5 text-sm font-medium">{t.actor}</legend>
      <Input
        type="search"
        aria-label={t.personSearch}
        placeholder={t.personSearch}
        aria-invalid={valid ? undefined : true}
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
      />
      {!valid && <p className="text-xs text-danger">{m.auth.fields.search}</p>}
      <NativeSelect
        aria-label={t.person}
        value={value}
        onChange={(e) => {
          const option = options.find((o) => o.id === e.target.value);
          setChosen(option);
          onChange(e.target.value);
        }}
      >
        <option value="">{t.anyone}</option>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </NativeSelect>
      {people.hasNextPage && (
        <Button type="button" variant="ghost" size="sm" className="justify-self-start" disabled={people.isFetchingNextPage} onClick={() => void people.fetchNextPage()}>
          {t.morePeople}
        </Button>
      )}
    </fieldset>
  );
}
