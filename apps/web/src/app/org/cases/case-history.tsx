import type { RevisionSummary } from '@mezq/contracts/cases';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { ContentSkeleton } from '~/components/page-skeleton';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { fill, useLocale, useMessages } from '~/i18n';
import { useAccountKey } from '../../account.ts';
import { formatDateTime } from '../../format.ts';
import { PageError } from '../page-error.tsx';
import { formatField } from './content-view.tsx';
import { listRevisions, readRevision, useCaseContext } from './data.ts';
import { getAt, pathLabel } from './fields.ts';
import { useLinkedDocuments, versionName } from './linked-documents.tsx';

/**
 * `/app/o/:slug/cases/:caseId/history`: every revision, newest first, with its reason, the fields it
 * changed and the documents it linked and unlinked (CAS-D8); on request, each changed field before
 * and after, read from the two revisions.
 */
export default function CaseHistory() {
  const { org, detail } = useCaseContext();
  const m = useMessages();
  const t = m.app.cases.history;
  const accountKey = useAccountKey();
  const revisions = useQuery({
    queryKey: [...accountKey, 'org', org.slug, 'cases', 'revisions', detail.id, detail.head.id],
    queryFn: () => listRevisions(org.slug, detail.id),
  });
  if (revisions.isPending) return <ContentSkeleton />;
  if (revisions.error) return <PageError error={revisions.error} onRetry={() => void revisions.refetch()} />;
  const items = revisions.data.items;
  return (
    <section aria-labelledby="history-title" className="grid gap-3">
      <h2 id="history-title" className="sr-only">
        {m.app.cases.tabs.history}
      </h2>
      <p className="text-sm text-muted-foreground">{t.description}</p>
      <ol className="divide-y rounded-lg border bg-card">
        {items.map((revision, i) => (
          <RevisionRow key={revision.id} revision={revision} parent={items[i + 1]} />
        ))}
      </ol>
    </section>
  );
}

function RevisionRow({ revision, parent }: { revision: RevisionSummary; parent: RevisionSummary | undefined }) {
  const { org, detail } = useCaseContext();
  const m = useMessages();
  const c = m.app.cases;
  const t = c.history;
  const locale = useLocale();
  const accountKey = useAccountKey();
  const [open, setOpen] = useState(false);
  const read = (id: string | undefined) => ({
    queryKey: [...accountKey, 'org', org.slug, 'cases', 'revision', detail.id, id],
    queryFn: () => readRevision(org.slug, detail.id, id as string),
    enabled: open && id !== undefined,
  });
  const after = useQuery(read(revision.id));
  const before = useQuery(read(parent?.id));
  const changes = [...revision.documentsAdded.map((d) => ({ ...d, added: true })), ...revision.documentsRemoved.map((d) => ({ ...d, added: false }))];
  // Names of the versions this revision links or unlinks, from the revisions read for the comparison.
  const known = [...(after.data?.documents ?? []), ...(before.data?.documents ?? [])].map((d) => ({ role: d.role, evidenceKind: d.evidenceKind, versionId: d.versionId, documentId: d.documentId }));
  const docs = useLinkedDocuments(org.slug, known.map((d) => d.documentId));
  const name = (versionId: string) => {
    const link = known.find((d) => d.versionId === versionId);
    return link ? versionName(m, docs, link) : versionId;
  };
  return (
    <li className="grid gap-3 px-4 py-4 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{fill(t.revision, { number: revision.number })}</span>
          {revision.id === detail.head.id && <Badge variant="outline">{t.current}</Badge>}
        </span>
        <span className="text-muted-foreground">{fill(t.by, { name: revision.createdBy.displayName ?? '—', date: formatDateTime(locale, revision.createdAt) })}</span>
      </div>
      <dl className="grid gap-x-6 gap-y-1.5 sm:grid-cols-[auto_1fr]">
        {revision.changeReason && (
          <>
            <dt className="text-xs text-muted-foreground">{t.reason}</dt>
            <dd className="break-words">{revision.changeReason}</dd>
          </>
        )}
        <dt className="text-xs text-muted-foreground">{t.changed}</dt>
        <dd>
          {revision.changedFields.length > 0 ? (
            <ul className="flex flex-wrap gap-1.5">
              {revision.changedFields.map((f) => (
                <li key={f}>
                  <Badge variant="outline">{pathLabel(c, f)}</Badge>
                </li>
              ))}
            </ul>
          ) : (
            <span className="text-muted-foreground">{parent ? t.onlyDocuments : t.noChanges}</span>
          )}
        </dd>
        {changes.length > 0 && (
          <>
            <dt className="text-xs text-muted-foreground">{t.added} / {t.removed}</dt>
            <dd>
              <ul className="grid gap-1">
                {changes.map((d) => (
                  <li key={`${d.added}-${d.versionId}-${d.role}`}>
                    <span className={d.added ? 'text-success' : 'text-danger'}>{d.added ? '+ ' : '− '}</span>
                    {c.documents.roles[d.role]}
                    {d.evidenceKind && ` · ${c.documents.evidenceKinds[d.evidenceKind]}`}
                    {': '}
                    <span className={open ? undefined : 'font-mono text-xs break-all'}>{open ? name(d.versionId) : d.versionId}</span>
                  </li>
                ))}
              </ul>
            </dd>
          </>
        )}
        <dt className="text-xs text-muted-foreground">{t.sha256}</dt>
        <dd className="font-mono text-xs break-all">{revision.contentSha256}</dd>
      </dl>
      {parent && revision.changedFields.length + changes.length > 0 && (
        <div className="grid gap-2">
          <Button type="button" variant="ghost" size="sm" className="justify-self-start" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? t.hide : t.compare}
          </Button>
          {open && revision.changedFields.length > 0 && after.data && before.data && (
            <div className="overflow-x-auto rounded-md border">
              <table className="w-full text-left text-sm">
                <thead className="border-b text-xs text-muted-foreground">
                  <tr>
                    <th scope="col" className="px-3 py-2 font-medium">{t.field}</th>
                    <th scope="col" className="px-3 py-2 font-medium">{t.before}</th>
                    <th scope="col" className="px-3 py-2 font-medium">{t.after}</th>
                  </tr>
                </thead>
                <tbody className="divide-y align-top">
                  {revision.changedFields.map((f) => (
                    <tr key={f}>
                      <th scope="row" className="px-3 py-2 font-medium">{pathLabel(c, f)}</th>
                      <td className="px-3 py-2 break-words whitespace-pre-wrap text-muted-foreground">{formatField(c, locale, f, getAt(before.data.content, f))}</td>
                      <td className="px-3 py-2 break-words whitespace-pre-wrap">{formatField(c, locale, f, getAt(after.data.content, f))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </li>
  );
}