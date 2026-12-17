import { auditExportQuery, auditQuery, holdsAny, ORG_READERS, type AuditEventView, type MemberView, type Page } from '@mezq/contracts/orgs';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { ContentSkeleton } from '~/components/page-skeleton';
import { PageHeader } from '~/components/page-header';
import { Button } from '~/components/ui/button';
import { Input, NativeSelect } from '~/components/ui/input';
import { fill, useLocale, useMessages, type Messages } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { api, ApiError, download, query } from '../api.ts';
import { errorText } from '../errors.ts';
import { formatDateTime } from '../format.ts';
import { validate } from '../forms.ts';
import { LoadMore } from '../load-more.tsx';
import { useOrganization } from './context.ts';
import { PageError } from './page-error.tsx';

/** At most this many events per export (AUD-D6); the server refuses a larger range. */
const MAX_EXPORT = 10_000;

type Draft = { action: string; actor: string; objectType: string; objectId: string; from: string; to: string };
const EMPTY: Draft = { action: '', actor: '', objectType: '', objectId: '', from: '', to: '' };

/** A datetime-local value (the browser's zone) as the ISO instant the API filters by; undefined when empty. */
function toInstant(local: string): string | undefined {
  if (!local) return undefined;
  const date = new Date(local);
  return Number.isNaN(date.getTime()) ? local : date.toISOString();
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

  // The members, active or not, name the actors and the accounts the events are about.
  const members = useQuery({
    queryKey: [...accountKey, 'org', org.slug, 'members', 'all'],
    queryFn: () => api<Page<MemberView>>(`/api/orgs/${org.slug}/members?limit=200`),
    enabled: allowed,
  });
  const names = new Map((members.data?.items ?? []).map((member) => [member.userId, member.displayName]));

  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [filters, setFilters] = useState<Record<string, string | undefined>>({});
  const [invalidFilters, setInvalidFilters] = useState(false);
  const events = useInfiniteQuery({
    queryKey: [...accountKey, 'org', org.slug, 'audit', filters],
    queryFn: ({ pageParam }) => api<Page<AuditEventView>>(`${base}${query({ ...filters, cursor: pageParam, limit: 50 })}`),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: allowed,
  });

  // The newest position of the stream, read from the unfiltered first page, sets the export's end.
  const head = Object.keys(filters).every((k) => filters[k] === undefined) ? events.data?.pages[0]?.items[0]?.seq : undefined;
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
      objectType: draft.objectType || undefined,
      objectId: draft.objectId.trim() || undefined,
      from: toInstant(draft.from),
      to: toInstant(draft.to),
    };
    const checked = validate(auditQuery, candidate);
    const ordered = !candidate.from || !candidate.to || candidate.from < candidate.to;
    setInvalidFilters(!checked.ok || !ordered);
    if (checked.ok && ordered) setFilters(candidate);
    else focusFirstInvalid(event.currentTarget);
  }

  function submitExport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fromSeq = exportForm.fromSeq.trim() || '1';
    const toSeq = exportForm.toSeq.trim() || (head === undefined ? undefined : String(head));
    const values = { format: exportForm.format, fromSeq, toSeq };
    const checked = validate(auditExportQuery, values);
    const fields = checked.ok ? new Set<string>() : checked.fields;
    // The server refuses more than MAX_EXPORT events: say so here, before asking.
    if (checked.ok && (checked.data.toSeq ?? head ?? 0) - checked.data.fromSeq + 1 > MAX_EXPORT) fields.add('range');
    setExportInvalid(fields);
    if (fields.size === 0) exported.mutate(values);
    else focusFirstInvalid(event.currentTarget);
  }

  const items = events.data?.pages.flatMap((p) => p.items) ?? [];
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
          <Field label={t.actor}>
            {(c) => (
              <NativeSelect {...c} {...text('actor')}>
                <option value="">{t.anyone}</option>
                {(members.data?.items ?? []).map((member) => (
                  <option key={member.userId} value={member.userId}>
                    {member.displayName} ({member.email})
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
          <Field label={t.objectId} error={invalidFilters ? t.invalidFilters : undefined}>
            {(c) => <Input {...c} className="font-mono" {...text('objectId')} />}
          </Field>
          <Field label={t.from}>{(c) => <Input {...c} type="datetime-local" {...text('from')} />}</Field>
          <Field label={t.to}>{(c) => <Input {...c} type="datetime-local" {...text('to')} />}</Field>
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
              setInvalidFilters(false);
            }}
          >
            {m.app.clearFilters}
          </Button>
        </div>
      </form>

      <div className="mt-6 grid gap-4">
        {events.isPending ? (
          <ContentSkeleton />
        ) : events.error ? (
          <PageError error={events.error} onRetry={() => void events.refetch()} />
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
        <form noValidate onSubmit={submitExport} className="mt-4 grid gap-4">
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
                  placeholder={head === undefined ? '1' : String(Math.max(1, head - MAX_EXPORT + 1))}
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
            <Button type="submit" className="mt-7" disabled={exported.isPending}>
              <Download aria-hidden data-icon="inline-start" />
              {t.download}
            </Button>
          </div>
        </form>
      </section>
    </>
  );
}

function AuditRow({ event, names }: { event: AuditEventView; names: ReadonlyMap<string, string> }) {
  const m = useMessages();
  const t = m.app.audit;
  const locale = useLocale();
  const role = (t.actorRoles as Record<string, string>)[event.actor.role] ?? event.actor.role;
  const type = (t.objectTypes as Record<string, string>)[event.object.type] ?? event.object.type;
  // An account the organization knows is named; anything else keeps its id.
  const objectName = event.object.id === null ? null : event.object.type === 'user' ? (names.get(event.object.id) ?? event.object.id) : event.object.id;
  return (
    <li className="grid gap-2 px-4 py-3 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <span className="font-mono text-xs text-muted-foreground">{fill(t.seq, { seq: event.seq })}</span>
        <time dateTime={event.occurredAt} className="text-muted-foreground">
          {formatDateTime(locale, event.occurredAt)}
        </time>
        <span className="font-medium">{actionLabel(m, event.action)}</span>
      </div>
      <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-[auto_1fr]">
        <dt className="text-xs text-muted-foreground">{t.who}</dt>
        <dd>
          {fill(t.actorLine, { name: event.actor.name ?? role, role })}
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
          <dt className="text-muted-foreground">{t.before}</dt>
          <dd>
            <pre className="overflow-x-auto rounded-md bg-muted p-2 font-mono">{JSON.stringify(event.oldValues, null, 2)}</pre>
          </dd>
          <dt className="text-muted-foreground">{t.after}</dt>
          <dd>
            <pre className="overflow-x-auto rounded-md bg-muted p-2 font-mono">{JSON.stringify(event.newValues, null, 2)}</pre>
          </dd>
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
