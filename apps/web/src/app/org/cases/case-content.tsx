import { caseContentV1, type RevisionSavedResponse, type RevisionView, type SubmitCaseResponse } from '@mezq/contracts/cases';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, RotateCcw, X } from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Button } from '~/components/ui/button';
import { Input, NativeSelect, Textarea } from '~/components/ui/input';
import { fill, useMessages } from '~/i18n';
import { useAccount, useAccountKey } from '../../account.ts';
import { api, isApiError } from '../../api.ts';
import { CommandDialog } from '../../command-dialog.tsx';
import { errorText } from '../../errors.ts';
import { ReadView } from './content-view.tsx';
import { caseBase, readReadiness, useCaseContext } from './data.ts';
import { atRow, BLANK_ROWS, canonical, checkDraft, getAt, groupRows, optionLabel, pathLabel, sameLinks, SECTIONS, setAt, type FieldSpec, type ListSpec } from './fields.ts';
import { LinkedDocuments, useLinkedDocuments, versionName, type LinkRow } from './linked-documents.tsx';
import { ReadinessPanel } from './readiness.tsx';

type Errors = ReadonlyMap<string, 'invalid' | 'statusRequired'>;
type Change = (path: string, value: unknown) => void;

const rowsOf = (head: RevisionView): LinkRow[] => head.documents.map((d) => ({ role: d.role, evidenceKind: d.evidenceKind, versionId: d.versionId, documentId: d.documentId }));

/**
 * `/app/o/:slug/cases/:caseId`: the case's content by sections, its documents and its readiness.
 * Whoever may edit (the API says so) edits a draft of the head they loaded; saving sends that head
 * as `expectedHeadRevisionId`, so a save over someone else's is refused (409) and shown as a
 * conflict, never merged. After a passed submission every save asks for its reason (CAS-D8).
 */
export default function CaseContent() {
  const { org, detail, refresh } = useCaseContext();
  const m = useMessages();
  const t = m.app.cases;
  const me = useAccount();
  const accountKey = useAccountKey();
  const queryClient = useQueryClient();
  const form = useRef<HTMLFormElement>(null);
  const editable = detail.permissions.edit;
  const url = caseBase(org.slug, detail.id);

  const [base, setBase] = useState(detail.head);
  const [draft, setDraft] = useState<unknown>(detail.head.content);
  const [links, setLinks] = useState<LinkRow[]>(rowsOf(detail.head));
  const [errors, setErrors] = useState<Errors>(new Map());
  const [notice, setNotice] = useState<{ saved: number } | 'unchanged' | 'invalid'>();
  const [failure, setFailure] = useState<unknown>();
  const [conflict, setConflict] = useState(false);
  const [askReason, setAskReason] = useState(false);
  const [submitNotice, setSubmitNotice] = useState<'submitted' | 'blockedNotice'>();
  const reset = (head: RevisionView) => {
    setBase(head);
    setDraft(head.content);
    setLinks(rowsOf(head));
    setErrors(new Map());
    setConflict(false);
  };

  const normalized = caseContentV1.safeParse(draft);
  const dirty = !normalized.success || canonical(normalized.data) !== canonical(base.content) || !sameLinks(links, base.documents);
  // Someone saved a newer head: without local changes the editor simply follows it.
  if (detail.head.id !== base.id && !dirty) reset(detail.head);
  const newer = detail.head.id !== base.id;

  const docs = useLinkedDocuments(org.slug, links.map((l) => l.documentId));
  const documentName = (versionId: string) => versionName(m, docs, links.find((l) => l.versionId === versionId) ?? rowsOf(detail.head).find((l) => l.versionId === versionId));
  const readiness = useQuery({
    queryKey: [...accountKey, 'org', org.slug, 'cases', 'readiness', detail.id, detail.head.id],
    queryFn: () => readReadiness(org.slug, detail.id),
  });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: [...accountKey, 'org', org.slug, 'cases'] });

  const save = useMutation({
    mutationFn: async (reason: string | undefined) => {
      setFailure(undefined);
      setNotice(undefined);
      const checked = checkDraft(draft);
      if (!checked.ok) return;
      try {
        const documents = links.map(({ role, evidenceKind, versionId }) => ({ role, evidenceKind, versionId }));
        const saved = await api<RevisionSavedResponse>(`${url}/revisions`, { method: 'POST', body: { expectedHeadRevisionId: base.id, content: checked.content, documents, ...(reason ? { reason } : {}) } });
        if (saved.status === 'unchanged') return setNotice('unchanged');
        const fresh = await refresh();
        if (fresh) reset(fresh.head);
        setNotice({ saved: saved.number });
        void invalidate();
      } catch (error) {
        if (isApiError(error, 409) && error.code === 'stale') {
          setConflict(true);
          void refresh();
        } else if (isApiError(error, 422) && error.code === 'reason_required') setAskReason(true);
        else setFailure(error);
      }
    },
  });
  const submit = useMutation({
    mutationFn: () => api<SubmitCaseResponse>(`${url}/submit`, { method: 'POST', body: { expectedHeadRevisionId: base.id } }),
    onMutate: () => setSubmitNotice(undefined),
    onSuccess: (outcome) => {
      setSubmitNotice(outcome.outcome === 'submitted' ? 'submitted' : 'blockedNotice');
      void invalidate();
    },
    onError: (error) => {
      if (isApiError(error, 409) && error.code === 'stale') setConflict(true);
    },
  });

  function onSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const checked = checkDraft(draft);
    setErrors(checked.ok ? new Map() : checked.errors);
    if (!checked.ok) {
      setNotice('invalid');
      return focusFirstInvalid(form.current);
    }
    if (detail.permissions.saveNeedsReason) setAskReason(true);
    else save.mutate(undefined);
  }

  const readOnlyText =
    detail.state === 'withdrawn' ? t.readOnlyClosed
    : detail.evaluationInProgress ? t.readOnlyEvaluating
    : detail.approver?.userId === me.id ? t.readOnlyApprover
    : t.readOnly;
  const change: Change = (path, value) => setDraft((current: unknown) => setAt(current, path, value));
  const panel = (
    <ReadinessPanel
      run={readiness.data}
      error={readiness.error ?? undefined}
      number={detail.head.number}
      dirty={editable && dirty}
      lastRun={detail.lastRuleRun}
      documentName={documentName}
      notice={submitNotice}
      submit={detail.permissions.submit ? { onSubmit: () => submit.mutate(), pending: submit.isPending, error: submit.error && !(isApiError(submit.error, 409) && submit.error.code === 'stale') ? submit.error : undefined } : undefined}
    />
  );

  if (!editable) {
    return (
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="grid content-start gap-4">
          <FormMessage tone="info">{readOnlyText}</FormMessage>
          <ReadView content={detail.head.content} />
          <LinkedDocuments slug={org.slug} links={rowsOf(detail.head)} docs={docs} editable={false} onChange={() => undefined} />
        </div>
        <div>{panel}</div>
      </div>
    );
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <form ref={form} noValidate onSubmit={onSave} className="grid content-start gap-4" aria-label={t.tabs.content}>
        {conflict && (
          <div role="alert" className="grid gap-3 rounded-md border border-danger-border bg-danger-surface px-4 py-3 text-sm text-danger">
            <p className="font-medium">{t.staleTitle}</p>
            <p>{t.staleText}</p>
            <ReloadButton onClick={() => reset(detail.head)} />
          </div>
        )}
        {!conflict && newer && (
          <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-info-border bg-info-surface px-4 py-3 text-sm text-info">
            <span>{fill(t.newerHead, { number: detail.head.number })}</span>
            <ReloadButton onClick={() => reset(detail.head)} />
          </div>
        )}
        {notice === 'invalid' && errors.size > 0 && <FormMessage tone="error">{t.invalidForm}</FormMessage>}
        {failure !== undefined && <FormMessage tone="error">{errorText(m, failure)}</FormMessage>}
        {SECTIONS.map((section) => (
          <section key={section.id} aria-labelledby={`section-${section.id}`} className="grid gap-4 rounded-lg border bg-card p-5">
            <div>
              <h2 id={`section-${section.id}`} className="text-base font-semibold">
                {t.sections[section.id]}
              </h2>
              <p className="mt-1 max-w-[38rem] text-xs text-muted-foreground">{t.sectionHints[section.id]}</p>
            </div>
            {groupRows(section.rows).map((group, g) =>
              'list' in group ? (
                <ListEditor key={group.list} spec={group} draft={draft} errors={errors} onChange={change} />
              ) : (
                <div key={g} className="grid gap-4 sm:grid-cols-2">
                  {group.fields.map((spec) => (
                    <FieldControl key={spec.path} spec={spec} path={spec.path} draft={draft} errors={errors} onChange={change} />
                  ))}
                </div>
              ),
            )}
          </section>
        ))}
        <LinkedDocuments slug={org.slug} links={links} docs={docs} editable onChange={setLinks} />
        <div className="sticky bottom-0 z-10 -mx-1 flex flex-wrap items-center justify-between gap-3 border-t bg-background px-1 py-3">
          <span role="status" className="text-sm text-muted-foreground">
            {notice && typeof notice === 'object' ? fill(t.saved, { number: notice.saved }) : notice === 'unchanged' ? t.unchanged : dirty ? t.dirty : fill(t.clean, { number: base.number })}
          </span>
          <Button type="submit" disabled={save.isPending}>
            {save.isPending ? t.saving : t.save}
          </Button>
        </div>
      </form>
      <div>{panel}</div>
      <CommandDialog
        command={
          askReason
            ? { title: t.reasonTitle, text: t.reasonText, submit: t.save, reason: true, run: (reason) => save.mutateAsync(reason), onDone: () => undefined }
            : undefined
        }
        onClose={() => setAskReason(false)}
      />
    </div>
  );
}

function ReloadButton({ onClick }: { onClick: () => void }) {
  const t = useMessages().app.cases;
  return (
    <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={onClick}>
      <RotateCcw aria-hidden data-icon="inline-start" />
      {t.reload}
    </Button>
  );
}

/** One field of the draft, by its kind; a blank choice is null, as the contract reads it. */
function FieldControl({ spec, path, draft, errors, onChange }: { spec: FieldSpec; path: string; draft: unknown; errors: Errors; onChange: Change }) {
  const t = useMessages().app.cases;
  const value = getAt(draft, path);
  const error = errors.get(path);
  const message = error === 'statusRequired' ? t.statusRequired : error && spec.kind.type === 'date' ? t.invalidDate : error ? t.invalidField : undefined;
  const label = (t.fields as Record<string, string>)[spec.path] ?? spec.path;
  const hint = (t.hints as Record<string, string>)[spec.path];
  const text = typeof value === 'string' ? value : '';
  const kind = spec.kind;
  return (
    <div className={spec.wide ? 'sm:col-span-2' : undefined}>
      <Field label={label} hint={hint} error={message}>
        {(c) =>
          kind.type === 'enum' ? (
            <NativeSelect {...c} value={text} onChange={(e) => onChange(path, e.target.value || null)}>
              {!kind.required && <option value="">{t.choose}</option>}
              {kind.options.map((o) => (
                <option key={o} value={o}>
                  {optionLabel(t, kind.set, o)}
                </option>
              ))}
            </NativeSelect>
          ) : kind.type === 'paragraph' ? (
            <Textarea {...c} value={text} onChange={(e) => onChange(path, e.target.value)} />
          ) : (
            <Input {...c} type={kind.type === 'date' ? 'date' : 'text'} className={kind.type === 'date' ? 'w-48' : undefined} value={text} onChange={(e) => onChange(path, e.target.value)} />
          )
        }
      </Field>
    </div>
  );
}

/** A list of the content (immediate actions, batches, CAPA actions): rows added blank and removed by hand. */
function ListEditor({ spec, draft, errors, onChange }: { spec: ListSpec; draft: unknown; errors: Errors; onChange: Change }) {
  const t = useMessages().app.cases;
  const rows = (getAt(draft, spec.list) ?? []) as unknown[];
  const error = errors.get(spec.list);
  return (
    <div className="grid gap-3">
      <h3 className="text-sm font-medium">{t.fields[spec.list]}</h3>
      {rows.length === 0 && <p className="text-sm text-muted-foreground">{t.noRows[spec.list]}</p>}
      {rows.map((_, i) => {
        const rowLabel = pathLabel(t, `${spec.list}[${i}]`);
        return (
          <fieldset key={i} className="grid gap-3 rounded-md border p-4">
            <legend className="px-1 text-xs font-medium">{rowLabel}</legend>
            <div className="grid gap-4 sm:grid-cols-2">
              {spec.fields.map((f) => (
                <FieldControl key={f.path} spec={f} path={atRow(f.path, i)} draft={draft} errors={errors} onChange={onChange} />
              ))}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="justify-self-start"
              aria-label={fill(t.removeRow, { row: rowLabel })}
              onClick={() => onChange(spec.list, rows.filter((__, j) => j !== i))}
            >
              <X aria-hidden data-icon="inline-start" />
              {t.remove}
            </Button>
          </fieldset>
        );
      })}
      {error && <p className="text-xs text-danger">{t.invalidField}</p>}
      <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={() => onChange(spec.list, [...rows, { ...BLANK_ROWS[spec.list] }])}>
        <Plus aria-hidden data-icon="inline-start" />
        {t.addRow[spec.list]}
      </Button>
    </div>
  );
}