import { DOCUMENT_READERS, DOCUMENT_WRITERS, type DocumentKind, type VersionView } from '@mezq/contracts/documents';
import { holdsAny } from '@mezq/contracts/orgs';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, BookMarked, Download, RotateCcw } from 'lucide-react';
import { useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { FormMessage } from '~/components/field';
import { PageHeader } from '~/components/page-header';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { fill, useLocale, useMessages } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { api, ApiError, download } from '../api.ts';
import { errorText } from '../errors.ts';
import { RefreshFailed } from '../load-error.tsx';
import { formatBytes, formatDateTime } from '../format.ts';
import { useOrganization } from './context.ts';
import { nextPoll, readDocument, type PollMemory } from './library.ts';
import { PageError, ReadPending } from './page-error.tsx';
import { UploadButton, UploadList, UploadNote, useUploads } from './uploads.tsx';
import { reasonTone, versionReason } from './version-reason.ts';
import { VersionBadge } from './version-status.tsx';

/** `/app/o/:slug/documents/:documentId`: one document and its immutable versions, newest first. */
export default function DocumentPage() {
  const m = useMessages();
  const t = m.app.documents;
  const locale = useLocale();
  const org = useOrganization();
  const id = useParams().documentId ?? '';
  const accountKey = useAccountKey();
  const queryClient = useQueryClient();
  const base = `/api/orgs/${org.slug}/documents/${encodeURIComponent(id)}`;
  const canRead = holdsAny(org.roles, DOCUMENT_READERS);
  const canWrite = holdsAny(org.roles, DOCUMENT_WRITERS);
  const uploads = useUploads(org.slug, id);
  const poll = useRef<PollMemory>({ unchanged: 0 });
  const detail = useQuery({
    queryKey: [...accountKey, 'org', org.slug, 'documents', 'detail', id],
    queryFn: () => readDocument(org.slug, id),
    enabled: canRead,
    refetchInterval: (current) => nextPoll(poll.current, current.state, current.state.data?.versions ?? []),
  });
  // Kept as a choice of text, so it follows a change of language.
  const [notice, setNotice] = useState<'retried' | 'kindChanged'>();
  const retry = useMutation({
    mutationFn: (version: VersionView) => api(`${base}/versions/${version.id}/retry`, { method: 'POST', body: {} }),
    onSuccess: () => {
      setNotice('retried');
      void queryClient.invalidateQueries({ queryKey: [...accountKey, 'org', org.slug, 'documents'] });
    },
  });
  // The SOP mark (DOC-D10): E4 consults every current SOP of the organization, linked or not.
  const setKind = useMutation({
    mutationFn: (kind: DocumentKind) => api(`${base}/kind`, { method: 'POST', body: { kind } }),
    onSuccess: () => {
      setNotice('kindChanged');
      void queryClient.invalidateQueries({ queryKey: [...accountKey, 'org', org.slug, 'documents'] });
    },
  });
  const fetchFile = useMutation({ mutationFn: (version: VersionView) => download(`${base}/versions/${version.id}/download`, version.fileName) });

  if (!canRead) return <PageError error={new ApiError(403, 'forbidden')} />;
  if (!detail.data) return <ReadPending query={detail} resource="document" />;
  const doc = detail.data;

  return (
    <>
      <Link to={`/app/o/${org.slug}/documents`} className="mb-4 inline-flex items-center gap-1.5 text-sm text-link underline-offset-4 hover:underline">
        <ArrowLeft aria-hidden className="size-4" />
        {t.back}
      </Link>
      <PageHeader
        title={doc.name}
        description={t.detailDescription}
        actions={canWrite && <UploadButton variant="outline" multiple={false} label={t.uploadVersion} onFiles={(files) => files.slice(0, 1).forEach((file) => void uploads.start(file))} />}
      />
      {canWrite && <UploadNote />}

      <div className="mt-6 grid gap-4">
        <RefreshFailed query={detail} />
        <UploadList items={uploads.items} versions={new Map(doc.versions.map((v) => [v.id, v]))} onDismiss={uploads.dismiss} />
        {notice && <FormMessage tone="success">{t[notice]}</FormMessage>}
        {retry.error && <FormMessage tone="error">{errorText(m, retry.error)}</FormMessage>}
        {setKind.error && <FormMessage tone="error">{errorText(m, setKind.error)}</FormMessage>}

        <section aria-labelledby="kind-title" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3 text-sm">
          <div className="grid gap-1">
            <h2 id="kind-title" className="flex items-center gap-2 font-medium">
              {t.kind}
              <Badge variant={doc.kind === 'sop' ? 'info' : 'outline'}>{t.kinds[doc.kind]}</Badge>
            </h2>
            <p className="text-muted-foreground">{doc.kind === 'sop' ? t.kindSop : t.kindOther}</p>
          </div>
          {canWrite && (
            <Button
              variant="outline"
              size="sm"
              disabled={setKind.isPending}
              onClick={() => {
                setNotice(undefined);
                setKind.mutate(doc.kind === 'sop' ? 'other' : 'sop');
              }}
            >
              <BookMarked aria-hidden data-icon="inline-start" />
              {doc.kind === 'sop' ? t.unmarkSop : t.markSop}
            </Button>
          )}
        </section>
        {fetchFile.error && <FormMessage tone="error">{`${m.app.downloadFailed} ${errorText(m, fetchFile.error)}`}</FormMessage>}

        <section aria-labelledby="versions-title" className="grid gap-3">
          <h2 id="versions-title" className="text-base font-semibold">
            {t.versionsTitle}
          </h2>
          <ol className="divide-y rounded-lg border bg-card">
            {doc.versions.map((version) => {
              const reason = versionReason(m, version);
              const quarantined = version.state === 'uploading' || version.state === 'scanning';
              return (
                <li key={version.id} className="grid gap-3 px-4 py-4 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <span className="flex flex-wrap items-center gap-3">
                      <span className="font-medium">{fill(t.version, { number: version.number })}</span>
                      <VersionBadge state={version.state} />
                    </span>
                    <span className="flex flex-wrap gap-2">
                      {canWrite && version.retryable && (
                        <Button variant="outline" size="sm" disabled={retry.isPending} aria-label={`${t.retry}: ${fill(t.version, { number: version.number })}`} onClick={() => {
                            setNotice(undefined);
                            retry.mutate(version);
                          }}
                        >
                          <RotateCcw aria-hidden data-icon="inline-start" />
                          {t.retry}
                        </Button>
                      )}
                      {version.downloadable && (
                        <Button variant="outline" size="sm" disabled={fetchFile.isPending} aria-label={`${t.download}: ${version.fileName}`} onClick={() => fetchFile.mutate(version)}>
                          <Download aria-hidden data-icon="inline-start" />
                          {t.download}
                        </Button>
                      )}
                    </span>
                  </div>
                  {reason && <p className={reasonTone(version.state)}>{reason}</p>}
                  {quarantined && <p className="text-muted-foreground">{t.quarantine}</p>}
                  <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-[auto_1fr]">
                    <dt className="text-xs text-muted-foreground">{t.file}</dt>
                    <dd className="break-all">
                      {version.fileName} · {formatBytes(locale, version.sizeBytes)}
                    </dd>
                    <dt className="text-xs text-muted-foreground">{t.uploaded}</dt>
                    <dd>
                      {version.uploadedBy.displayName ?? '—'} · {formatDateTime(locale, version.uploadedAt ?? version.createdAt)}
                    </dd>
                    {version.sha256 && (
                      <>
                        <dt className="text-xs text-muted-foreground">{t.sha256}</dt>
                        <dd className="font-mono text-xs break-all">{version.sha256}</dd>
                      </>
                    )}
                  </dl>
                </li>
              );
            })}
          </ol>
        </section>
      </div>
    </>
  );
}