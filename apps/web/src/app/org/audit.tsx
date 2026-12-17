import { auditExportQuery, auditQuery, holdsAny, ORG_READERS, type AuditEventView, type Page } from '@mezq/contracts/orgs';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Field, FormMessage } from '~/components/field';
import { ContentSkeleton } from '~/components/page-skeleton';
import { PageHeader } from '~/components/page-header';
import { Button } from '~/components/ui/button';
import { Input, NativeSelect } from '~/components/ui/input';
import { useLocale, useMessages } from '~/i18n';
import { api, ApiError, query } from '../api.ts';
import { formatDateTime } from '../format.ts';
import { validate } from '../forms.ts';
import { LoadMore } from '../load-more.tsx';
import { useOrganization } from './context.ts';
import { PageError } from './page-error.tsx';

type Draft = { action: string; actor: string; objectType: string; objectId: string; from: string; to: string };
const EMPTY: Draft = { action: '', actor: '', objectType: '', objectId: '', from: '', to: '' };

/** A datetime-local value (the browser's zone) as the ISO instant the API filters by; undefined when empty. */
function toInstant(local: string): string | undefined {
  if (!local) return undefined;
  const date = new Date(local);
  return Number.isNaN(date.getTime()) ? local : date.toISOString();
}

/** `/app/o/:slug/audit`: the organization's chained audit trail (AUD-D5), its filters and its export (AUD-D6). */
export default function Audit() {
  const m = useMessages();
  const t = m.app.audit;
  const org = useOrganization();
  const base = `/api/orgs/${org.slug}/audit`;
  const allowed = holdsAny(org.roles, ORG_READERS);

  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [filters, setFilters] = useState<Record<string, string | undefined>>({});
  const [invalidFilters, setInvalidFilters] = useState(false);
  const events = useInfiniteQuery({
    queryKey: ['org', org.slug, 'audit', filters],
    queryFn: ({ pageParam }) => api<Page<AuditEventView>>(`${base}${query({ ...filters, cursor: pageParam, limit: 50 })}`),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: allowed,
  });

  const [exportForm, setExportForm] = useState({ format: 'csv', fromSeq: '', toSeq: '' });
  const [exportInvalid, setExportInvalid] = useState(new Set<string>());

  if (!allowed) return <PageError error={new ApiError(403, 'forbidden')} />;

  function apply(event: FormEvent) {
    event.preventDefault();
    const candidate = {
      action: draft.action.trim() || undefined,
      actor: draft.actor.trim().toLowerCase() || undefined,
      objectType: draft.objectType.trim() || undefined,
      objectId: draft.objectId.trim() || undefined,
      from: toInstant(draft.from),
      to: toInstant(draft.to),
    };
    const checked = validate(auditQuery, candidate);
    setInvalidFilters(!checked.ok);
    if (checked.ok) setFilters(candidate);
  }

  function download(event: FormEvent) {
    event.preventDefault();
    const values = { format: exportForm.format, fromSeq: exportForm.fromSeq || undefined, toSeq: exportForm.toSeq || undefined };
    const checked = validate(auditExportQuery, values);
    setExportInvalid(checked.ok ? new Set() : checked.fields);
    // A plain navigation: the answer is an attachment, so the page stays and the browser saves the file.
    if (checked.ok) window.location.assign(`${base}/export${query(values)}`);
  }

  const items = events.data?.pages.flatMap((p) => p.items) ?? [];
  const text = (key: keyof Draft) => ({ value: draft[key], onChange: (e: { target: { value: string } }) => setDraft({ ...draft, [key]: e.target.value }) });
  return (
    <>
      <PageHeader title={t.title} description={t.description} />

      <form role="search" noValidate onSubmit={apply} className="mt-6 grid gap-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <Field label={t.action}>{(c) => <Input {...c} className="font-mono" placeholder="organizations.invitation.created" {...text('action')} />}</Field>
          <Field label={t.objectType}>{(c) => <Input {...c} className="font-mono" {...text('objectType')} />}</Field>
          <Field label={t.objectId}>{(c) => <Input {...c} className="font-mono" {...text('objectId')} />}</Field>
          <Field label={t.actor}>{(c) => <Input {...c} className="font-mono" {...text('actor')} />}</Field>
          <Field label={t.from}>{(c) => <Input {...c} type="datetime-local" {...text('from')} />}</Field>
          <Field label={t.to}>{(c) => <Input {...c} type="datetime-local" {...text('to')} />}</Field>
        </div>
        {invalidFilters && <FormMessage tone="error">{t.invalidFilters}</FormMessage>}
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
              <AuditRow key={event.id} event={event} />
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
        <form noValidate onSubmit={download} className="mt-4 flex flex-wrap items-start gap-3">
          <Field label={t.format}>
            {(c) => (
              <NativeSelect {...c} className="w-32" value={exportForm.format} onChange={(e) => setExportForm({ ...exportForm, format: e.target.value })}>
                <option value="csv">CSV</option>
                <option value="json">JSON</option>
              </NativeSelect>
            )}
          </Field>
          <Field label={t.fromSeq} error={exportInvalid.has('fromSeq') ? m.auth.fields.seq : undefined}>
            {(c) => <Input {...c} className="w-36" inputMode="numeric" placeholder="1" value={exportForm.fromSeq} onChange={(e) => setExportForm({ ...exportForm, fromSeq: e.target.value })} />}
          </Field>
          <Field label={t.toSeq} error={exportInvalid.has('toSeq') ? m.auth.fields.seq : undefined}>
            {(c) => <Input {...c} className="w-36" inputMode="numeric" value={exportForm.toSeq} onChange={(e) => setExportForm({ ...exportForm, toSeq: e.target.value })} />}
          </Field>
          <Button type="submit" className="mt-7">
            <Download aria-hidden data-icon="inline-start" />
            {t.download}
          </Button>
        </form>
      </section>
    </>
  );
}

function AuditRow({ event }: { event: AuditEventView }) {
  const app = useMessages().app;
  const m = app.audit;
  const locale = useLocale();
  const role = (m.actorRoles as Record<string, string>)[event.actor.role] ?? event.actor.role;
  return (
    <li className="grid gap-2 px-4 py-3 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <span className="font-mono text-xs text-muted-foreground" title={m.seq}>
          #{event.seq}
        </span>
        <time dateTime={event.occurredAt} className="text-muted-foreground">
          {formatDateTime(locale, event.occurredAt)}
        </time>
        <span className="font-mono text-xs font-medium">{event.action}</span>
      </div>
      <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-[auto_1fr]">
        <dt className="text-xs text-muted-foreground">{m.who}</dt>
        <dd>
          {event.actor.name ?? role} <span className="text-muted-foreground">· {role}</span>
          {event.actor.email && <span className="block text-xs break-all text-muted-foreground">{event.actor.email}</span>}
        </dd>
        <dt className="text-xs text-muted-foreground">{m.object}</dt>
        <dd className="font-mono text-xs break-all">
          {event.object.type}
          {event.object.id && ` · ${event.object.id}`}
        </dd>
        {event.reason && (
          <>
            <dt className="text-xs text-muted-foreground">{app.reason}</dt>
            <dd className="break-words">{event.reason}</dd>
          </>
        )}
      </dl>
      <details className="text-xs">
        <summary className="w-fit cursor-pointer rounded-sm text-link">{m.details}</summary>
        <dl className="mt-2 grid gap-x-6 gap-y-1 sm:grid-cols-[auto_1fr]">
          {event.sourceEventId && (
            <>
              <dt className="text-muted-foreground">{m.copied}</dt>
              <dd className="font-mono break-all">{event.sourceEventId}</dd>
            </>
          )}
          <dt className="text-muted-foreground">{m.before}</dt>
          <dd>
            <pre className="overflow-x-auto rounded-md bg-muted p-2 font-mono">{JSON.stringify(event.oldValues, null, 2)}</pre>
          </dd>
          <dt className="text-muted-foreground">{m.after}</dt>
          <dd>
            <pre className="overflow-x-auto rounded-md bg-muted p-2 font-mono">{JSON.stringify(event.newValues, null, 2)}</pre>
          </dd>
          {event.requestId && (
            <>
              <dt className="text-muted-foreground">{m.request}</dt>
              <dd className="font-mono break-all">{event.requestId}</dd>
            </>
          )}
          <dt className="text-muted-foreground">{m.hash}</dt>
          <dd className="font-mono break-all">{event.hash}</dd>
        </dl>
      </details>
    </li>
  );
}
