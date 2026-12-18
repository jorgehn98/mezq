import { DOCUMENT_READERS, DOCUMENT_WRITERS, documentsQuery, type VersionView } from '@mezq/contracts/documents';
import { holdsAny } from '@mezq/contracts/orgs';
import { useInfiniteQuery } from '@tanstack/react-query';
import { FileText } from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { EmptyState } from '~/components/empty-state';
import { Field, focusFirstInvalid } from '~/components/field';
import { ContentSkeleton } from '~/components/page-skeleton';
import { PageHeader } from '~/components/page-header';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { Input } from '~/components/ui/input';
import { fill, useLocale, useMessages } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { ApiError } from '../api.ts';
import { formatBytes, formatDateTime } from '../format.ts';
import { validate } from '../forms.ts';
import { LoadMore } from '../load-more.tsx';
import { useOrganization } from './context.ts';
import { listDocuments, nextPoll, type PollMemory } from './library.ts';
import { PageError } from './page-error.tsx';
import { UploadButton, UploadList, useUploads } from './uploads.tsx';
import { versionReason } from './version-reason.ts';
import { VersionBadge } from './version-status.tsx';

/** `/app/o/:slug/documents`: the organization's library (DOC-D6); every role reads, the auditor never uploads. */
export default function Documents() {
  const m = useMessages();
  const t = m.app.documents;
  const locale = useLocale();
  const org = useOrganization();
  const accountKey = useAccountKey();
  const canRead = holdsAny(org.roles, DOCUMENT_READERS);
  const canUpload = holdsAny(org.roles, DOCUMENT_WRITERS);
  const uploads = useUploads(org.slug);

  const [draft, setDraft] = useState('');
  const [q, setQ] = useState<string>();
  const [searchInvalid, setSearchInvalid] = useState(false);
  // Refreshed only while a shown version moves, less often the longer nothing changes.
  const poll = useRef<PollMemory>({ unchanged: 0 });
  const documents = useInfiniteQuery({
    queryKey: [...accountKey, 'org', org.slug, 'documents', 'list', q],
    queryFn: ({ pageParam }) => listDocuments(org.slug, { q, cursor: pageParam, limit: 50 }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: canRead,
    refetchInterval: (current) => nextPoll(poll.current, current.state.data?.pages.flatMap((p) => p.items.map((d) => d.latest)) ?? []),
  });

  if (!canRead) return <PageError error={new ApiError(403, 'forbidden')} />;

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const candidate = draft.trim() || undefined;
    const checked = validate(documentsQuery, candidate ? { q: candidate } : {});
    setSearchInvalid(!checked.ok);
    if (checked.ok) setQ(candidate);
    else focusFirstInvalid(event.currentTarget);
  }

  const items = documents.data?.pages.flatMap((p) => p.items) ?? [];
  const versions = new Map<string, VersionView>(items.map((d) => [d.latest.id, d.latest]));
  const start = (files: File[]) => files.forEach((file) => void uploads.start(file));
  return (
    <>
      <PageHeader title={t.title} description={t.description} actions={canUpload && <UploadButton label={t.upload} onFiles={start} />} />
      {canUpload && <p className="mt-3 text-xs text-muted-foreground">{t.formats}</p>}

      <div className="mt-6 grid gap-4">
        <UploadList items={uploads.items} versions={versions} onDismiss={uploads.dismiss} />
        <form role="search" noValidate onSubmit={apply} className="flex flex-wrap items-start gap-3">
          <Field label={t.search} error={searchInvalid ? m.auth.fields.search : undefined}>
            {(c) => <Input {...c} type="search" className="w-72" value={draft} onChange={(e) => setDraft(e.target.value)} />}
          </Field>
          <Button type="submit" variant="outline" className="mt-7">
            {m.app.filter}
          </Button>
        </form>

        {documents.isPending ? (
          <ContentSkeleton />
        ) : documents.error ? (
          <PageError error={documents.error} onRetry={() => void documents.refetch()} />
        ) : items.length === 0 ? (
          q ? (
            <p className="rounded-lg border border-dashed px-6 py-10 text-center text-sm text-muted-foreground">{t.noMatch}</p>
          ) : (
            <EmptyState icon={FileText} title={t.emptyTitle} text={canUpload ? t.emptyText : t.emptyReader} />
          )
        ) : (
          <div className="overflow-x-auto rounded-lg border bg-card">
            <table className="w-full text-left text-sm">
              <thead className="border-b text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.name}</th>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.state}</th>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.uploadedBy}</th>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.updated}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {items.map((doc) => {
                  const reason = versionReason(m, doc.latest);
                  return (
                    <tr key={doc.id}>
                      <td className="px-4 py-3">
                        <span className="flex flex-wrap items-center gap-2">
                          <Link to={`/app/o/${org.slug}/documents/${doc.id}`} className="font-medium break-all text-link underline-offset-4 hover:underline">
                            {doc.name}
                          </Link>
                          {doc.kind === 'sop' && <Badge variant="outline">{t.kinds.sop}</Badge>}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {fill(t.version, { number: doc.latest.number })} · {doc.latest.format.toUpperCase()} · {formatBytes(locale, doc.latest.sizeBytes)}
                          {doc.versions > 1 && ` · ${fill(t.versions, { count: doc.versions })}`}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <VersionBadge state={doc.latest.state} />
                        {reason && <span className="mt-1 block max-w-xs text-xs text-muted-foreground">{reason}</span>}
                      </td>
                      <td className="px-4 py-3">{doc.latest.uploadedBy.displayName ?? '—'}</td>
                      <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">{formatDateTime(locale, doc.updatedAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {documents.data && <LoadMore query={documents} shown={items.length} total={documents.data.pages[0]?.total ?? 0} />}
      </div>
    </>
  );
}