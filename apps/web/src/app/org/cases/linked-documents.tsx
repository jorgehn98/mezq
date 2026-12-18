import { CASE_DOCUMENT_ROLES, EVIDENCE_KINDS, type CaseDocumentLink, type CaseDocumentRole, type EvidenceKind } from '@mezq/contracts/cases';
import { documentsQuery, type DocumentDetail } from '@mezq/contracts/documents';
import { useQueries, useQuery } from '@tanstack/react-query';
import { Link2, X } from 'lucide-react';
import { useDeferredValue, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { Field, focusFirstInvalid } from '~/components/field';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '~/components/ui/dialog';
import { Input, NativeSelect } from '~/components/ui/input';
import { fill, useMessages } from '~/i18n';
import { useAccountKey } from '../../account.ts';
import { listDocuments, readDocument } from '../library.ts';
import { VersionBadge } from '../version-status.tsx';
import { pickLink, shownVersion, TEXT_STATES, type LinkProblem } from './link-pick.ts';

/** A link as the editor holds it: the contract's link and the document it belongs to. */
export type LinkRow = CaseDocumentLink & { documentId: string };

/** The library's detail of each linked document, by id: its name, kind and versions. */
export function useLinkedDocuments(slug: string, documentIds: readonly string[]) {
  const accountKey = useAccountKey();
  const unique = [...new Set(documentIds)];
  const results = useQueries({
    queries: unique.map((id) => ({ queryKey: [...accountKey, 'org', slug, 'documents', 'detail', id], queryFn: () => readDocument(slug, id) })),
  });
  const byId = new Map<string, DocumentDetail>();
  results.forEach((r, i) => r.data && byId.set(unique[i] as string, r.data));
  return byId;
}

/** «Nombre · versión N» of a linked version, or the generic label until its document is read. */
export function versionName(m: ReturnType<typeof useMessages>, docs: ReadonlyMap<string, DocumentDetail>, link: { documentId: string; versionId: string } | undefined): string {
  const doc = link && docs.get(link.documentId);
  const version = doc?.versions.find((v) => v.id === link?.versionId);
  return doc && version ? `${doc.name} · ${fill(m.app.documents.version, { number: version.number }).toLocaleLowerCase()}` : m.app.cases.documents.unknown;
}

/** The documents of the revision being edited or read (CAS-D5), by role, each pinned to a version. */
export function LinkedDocuments({ slug, links, docs, editable, onChange }: { slug: string; links: LinkRow[]; docs: ReadonlyMap<string, DocumentDetail>; editable: boolean; onChange: (links: LinkRow[]) => void }) {
  const m = useMessages();
  const t = m.app.cases;
  const [open, setOpen] = useState(false);
  const ordered = [...links].sort((a, b) => CASE_DOCUMENT_ROLES.indexOf(a.role) - CASE_DOCUMENT_ROLES.indexOf(b.role));
  return (
    <section aria-labelledby="section-documents" className="grid gap-4 rounded-lg border bg-card p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="section-documents" className="text-base font-semibold">
            {t.sections.documents}
          </h2>
          <p className="mt-1 max-w-[38rem] text-xs text-muted-foreground">{t.sectionHints.documents}</p>
        </div>
        {editable && (
          <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
            <Link2 aria-hidden data-icon="inline-start" />
            {t.documents.link}
          </Button>
        )}
      </div>
      {ordered.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t.documents.none}</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {ordered.map((link) => {
            const doc = docs.get(link.documentId);
            const version = doc?.versions.find((v) => v.id === link.versionId);
            const newest = doc?.versions.find((v) => TEXT_STATES.includes(v.state));
            const name = versionName(m, docs, link);
            return (
              <li key={link.versionId} className="flex flex-wrap items-start justify-between gap-3 px-3 py-3 text-sm">
                <div className="grid min-w-0 gap-1">
                  <span className="text-xs text-muted-foreground">
                    {t.documents.roles[link.role]}
                    {link.evidenceKind && ` · ${t.documents.evidenceKinds[link.evidenceKind]}`}
                  </span>
                  {doc ? (
                    <Link to={`/app/o/${slug}/documents/${link.documentId}`} className="font-medium break-all text-link underline-offset-4 hover:underline">
                      {name}
                    </Link>
                  ) : (
                    <span className="font-medium">{name}</span>
                  )}
                  <span className="flex flex-wrap items-center gap-2">
                    {version && <VersionBadge state={version.state} />}
                    {doc?.kind === 'sop' && <Badge variant="outline">{t.documents.sopNote}</Badge>}
                  </span>
                  {version && newest && newest.number > version.number && <span className="text-xs text-warning">{t.documents.newer}</span>}
                </div>
                {editable && (
                  <Button type="button" variant="ghost" size="icon" aria-label={fill(t.documents.unlink, { name })} title={fill(t.documents.unlink, { name })} onClick={() => onChange(links.filter((l) => l.versionId !== link.versionId))}>
                    <X aria-hidden />
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {editable && <LinkDialog slug={slug} open={open} links={links} onClose={() => setOpen(false)} onAdd={(link) => onChange([...links, link])} />}
    </section>
  );
}

function LinkDialog({ slug, open, links, onClose, onAdd }: { slug: string; open: boolean; links: LinkRow[]; onClose: () => void; onAdd: (link: LinkRow) => void }) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      {/* The popup unmounts when closed, so each link starts from an empty form. */}
      <DialogContent className="max-w-xl">{open && <LinkForm slug={slug} links={links} onClose={onClose} onAdd={onAdd} />}</DialogContent>
    </Dialog>
  );
}

function LinkForm({ slug, links, onClose, onAdd }: { slug: string; links: LinkRow[]; onClose: () => void; onAdd: (link: LinkRow) => void }) {
  const m = useMessages();
  const t = m.app.cases.documents;
  const accountKey = useAccountKey();
  const taken = new Set(links.map((l) => l.role));
  const [role, setRole] = useState<CaseDocumentRole>(taken.has('deviation_report') ? 'evidence' : 'deviation_report');
  const [kind, setKind] = useState<EvidenceKind | ''>('');
  const [q, setQ] = useState('');
  const [documentId, setDocumentId] = useState('');
  const [versionId, setVersionId] = useState('');
  const [problem, setProblem] = useState<LinkProblem>();
  const term = useDeferredValue(q.trim());
  const searchValid = documentsQuery.safeParse(term ? { q: term } : {}).success;
  const found = useQuery({
    queryKey: [...accountKey, 'org', slug, 'documents', 'list', term || undefined, 'pick'],
    queryFn: () => listDocuments(slug, { q: term || undefined, limit: 50 }),
    enabled: searchValid,
  });
  const detail = useQuery({ queryKey: [...accountKey, 'org', slug, 'documents', 'detail', documentId], queryFn: () => readDocument(slug, documentId), enabled: documentId !== '' });
  // Only a version whose bytes arrived has a hash to pin (CAS-D9); the newest comes first.
  const versions = detail.data?.versions.filter((v) => v.sha256 !== null) ?? [];
  const shownDocuments = found.data?.items ?? [];
  // A document the current search no longer lists is no longer chosen: what is linked is always what is seen.
  const chosenDocument = shownDocuments.some((d) => d.id === documentId) ? documentId : '';
  const chosenVersion = shownVersion(versions, versionId);
  const chosenState = versions.find((v) => v.id === chosenVersion)?.state;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // The dialog is portalled out of the editor's form, but React still bubbles its submit there.
    event.stopPropagation();
    const picked = pickLink({ role, kind, documentId: chosenDocument, shownDocumentIds: shownDocuments.map((d) => d.id), versions, versionId, links });
    if ('problem' in picked) {
      setProblem(picked.problem);
      return focusFirstInvalid(event.currentTarget);
    }
    onAdd({ ...picked.link, documentId: chosenDocument });
    onClose();
  }

  return (
    <form noValidate onSubmit={submit} className="grid gap-4">
      <DialogTitle>{t.linkTitle}</DialogTitle>
      <DialogDescription>{t.linkText}</DialogDescription>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t.role} error={problem === 'singleTaken' ? t.singleTaken : undefined}>
          {(c) => (
            <NativeSelect {...c} value={role} onChange={(e) => setRole(e.target.value as CaseDocumentRole)}>
              {CASE_DOCUMENT_ROLES.map((r) => (
                <option key={r} value={r}>
                  {t.roles[r]}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>
        {role === 'evidence' && (
          <Field label={t.evidenceKind} error={problem === 'kind' ? t.kindRequired : undefined}>
            {(c) => (
              <NativeSelect {...c} value={kind} onChange={(e) => setKind(e.target.value as EvidenceKind | '')}>
                <option value="" disabled>
                  {m.app.cases.choose}
                </option>
                {EVIDENCE_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {t.evidenceKinds[k]}
                  </option>
                ))}
              </NativeSelect>
            )}
          </Field>
        )}
      </div>
      <Field label={t.search} error={searchValid ? undefined : m.auth.fields.search}>
        {(c) => (
          <Input
            {...c}
            type="search"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              // A new search starts a new choice.
              setDocumentId('');
              setVersionId('');
            }}
          />
        )}
      </Field>
      {found.error && <LoadError text={t.searchFailed} onRetry={() => void found.refetch()} />}
      <Field label={t.document} error={problem === 'document' ? t.documentRequired : problem === 'twice' ? t.twice : undefined}>
        {(c) => (
          <NativeSelect
            {...c}
            value={chosenDocument}
            onChange={(e) => {
              setDocumentId(e.target.value);
              setVersionId('');
            }}
          >
            <option value="">{found.data && shownDocuments.length === 0 ? t.noDocuments : t.chooseDocument}</option>
            {shownDocuments.map((d) => (
              <option key={d.id} value={d.id}>
                {d.kind === 'sop' ? `${d.name} · SOP` : d.name}
              </option>
            ))}
          </NativeSelect>
        )}
      </Field>
      {chosenDocument && detail.error && <LoadError text={t.versionsFailed} onRetry={() => void detail.refetch()} />}
      {chosenDocument && !detail.error && (
        <Field
          label={t.version}
          hint={detail.data && versions.length === 0 ? t.noVersions : chosenState && !TEXT_STATES.includes(chosenState) ? fill(t.notReadyVersion, { state: m.app.documents.states[chosenState] }) : undefined}
        >
          {(c) => (
            <NativeSelect {...c} value={chosenVersion} onChange={(e) => setVersionId(e.target.value)}>
              {versions.map((v) => (
                <option key={v.id} value={v.id}>
                  {fill(t.versionLabel, { number: v.number, state: m.app.documents.states[v.state] })}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>
      )}
      <DialogFooter>
        <DialogClose render={<Button variant="outline" type="button" />}>{m.app.cancel}</DialogClose>
        <Button type="submit">{t.add}</Button>
      </DialogFooter>
    </form>
  );
}

/** A read that failed, said in place, with a retry (DESIGN.md §9). */
export function LoadError({ text, onRetry }: { text: string; onRetry: () => void }) {
  const m = useMessages();
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-danger-border bg-danger-surface px-3 py-2 text-sm text-danger">
      <span>{text}</span>
      <Button type="button" variant="outline" size="sm" onClick={onRetry}>
        {m.app.retry}
      </Button>
    </div>
  );
}