import { caseContentV1, type CaseState, type RevisionSavedResponse, type RevisionView, type SubmitCaseResponse } from '@mezq/contracts/cases';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, RotateCcw, X } from 'lucide-react';
import { createContext, use, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Form } from '~/components/form';
import { Button } from '~/components/ui/button';
import { Input, NativeSelect, Textarea } from '~/components/ui/input';
import { fill, useMessages } from '~/i18n';
import { useAccount, useAccountKey } from '../../account.ts';
import { api, isApiError } from '../../api.ts';
import { CommandDialog } from '../../command-dialog.tsx';
import { errorText } from '../../errors.ts';
import { badDates } from '../../forms.ts';
import { useUnsaved } from '../../unsaved.ts';
import { ReadView } from './content-view.tsx';
import { caseBase, readReadiness, useCaseContext } from './data.ts';
import {
  atRow,
  BLANK_ROWS,
  canonical,
  checkDraft,
  getAt,
  groupRows,
  optionLabel,
  pathLabel,
  sameLinks,
  SECTIONS,
  setAt,
  withoutRow,
  type FieldSpec,
  type ListPath,
  type ListSpec,
} from './fields.ts';
import { LinkedDocuments, useLinkedDocuments, versionName, type LinkRow } from './linked-documents.tsx';
import { ReadinessPanel } from './readiness.tsx';

/** `badDate`: the control holds an impossible or half-typed date, which the browser gives as blank (forms.ts). */
type Errors = ReadonlyMap<string, 'invalid' | 'statusRequired' | 'badDate'>;
type Change = (path: string, value: unknown) => void;
type RowKeys = Record<ListPath, number[]>;
/**
 * What the page last told the user, and about which revision and state: it is shown only while the
 * case is still there and nothing was edited since.
 */
type Notice = { kind: 'saved' | 'unchanged' | 'submitted' | 'blockedNotice'; number?: number; headId: string; state: CaseState };

const LISTS = Object.keys(BLANK_ROWS) as ListPath[];
const rowsOf = (head: RevisionView): LinkRow[] => head.documents.map((d) => ({ role: d.role, evidenceKind: d.evidenceKind, versionId: d.versionId, documentId: d.documentId }));
// Keys of the rows of the lists: a row keeps its key, and so its controls and focus, when another one goes.
let lastRowKey = 0;
const keysFor = (content: unknown): RowKeys =>
  Object.fromEntries(LISTS.map((list) => [list, ((getAt(content, list) ?? []) as unknown[]).map(() => ++lastRowKey)])) as RowKeys;

/**
 * `/app/o/:slug/cases/:caseId`: the case's content by sections, its documents and its readiness.
 * Whoever may edit (the API says so) edits a draft of the head they loaded; saving sends that head
 * as `expectedHeadRevisionId`, so a save over someone else's is refused (409) and shown as a
 * conflict, never merged; what was written stays on screen, read only, also when the case takes no more
 * edits by then. While a save or a submission runs the form is locked, and leaving with
 * unsaved changes asks first. After a passed submission every save asks for its reason (CAS-D8).
 */
export default function CaseContent() {
  const { org, detail, refresh, clearNotice } = useCaseContext();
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
  const [rowKeys, setRowKeys] = useState(() => keysFor(detail.head.content));
  const [links, setLinks] = useState<LinkRow[]>(rowsOf(detail.head));
  const [errors, setErrors] = useState<Errors>(new Map());
  const badDate = [...errors.values()].includes('badDate');
  // The date controls are drawn again when a reset leaves behind what was typed in them and is no date.
  const [dateKey, setDateKey] = useState(0);
  const [invalid, setInvalid] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const [failure, setFailure] = useState<unknown>();
  const [conflict, setConflict] = useState<'save' | 'submit'>();
  const [askReason, setAskReason] = useState(false);
  const reset = (head: RevisionView) => {
    setBase(head);
    setDraft(head.content);
    setRowKeys(keysFor(head.content));
    setLinks(rowsOf(head));
    if (badDate) setDateKey(dateKey + 1);
    setErrors(new Map());
    setInvalid(false);
    setConflict(undefined);
  };

  const normalized = caseContentV1.safeParse(draft);
  const dirty = badDate || !normalized.success || canonical(normalized.data) !== canonical(base.content) || !sameLinks(links, base.documents);
  // Something was written, or refused, on a case that takes no more edits: it stays, to be copied, until it is let go.
  const closed = !editable && (dirty || conflict !== undefined);
  // Let go once a command that ends editing was confirmed (case.tsx).
  useUnsaved('content', dirty, () => {
    setFailure(undefined);
    reset(detail.head);
  });
  const newer = detail.head.id !== base.id;
  // Someone saved a newer head: without local changes, and outside a conflict the user must see, the editor follows it.
  if (newer && !dirty && !conflict) reset(detail.head);
  const shown = notice && notice.headId === detail.head.id && notice.state === detail.state && !dirty ? notice : undefined;

  const docs = useLinkedDocuments(org.slug, [...links, ...rowsOf(detail.head)].map((l) => l.documentId));
  const documentName = (versionId: string) => versionName(m, docs, links.find((l) => l.versionId === versionId) ?? rowsOf(detail.head).find((l) => l.versionId === versionId));
  const readiness = useQuery({
    queryKey: [...accountKey, 'org', org.slug, 'cases', 'readiness', detail.id, detail.head.id],
    queryFn: () => readReadiness(org.slug, detail.id),
  });
  // The rules ran on a newer head than the page holds (someone saved meanwhile): read the case again
  // first, once per such run, and show the results only for the head the page shows.
  const run = readiness.data;
  const runOfHead = run?.revisionId === detail.head.id ? run : undefined;
  const askedFor = useRef<string>(undefined);
  useEffect(() => {
    if (!run || run.revisionId === detail.head.id || askedFor.current === run.revisionId) return;
    askedFor.current = run.revisionId;
    void refresh();
  }, [run, detail.head.id, refresh]);
  const invalidate = () => queryClient.invalidateQueries({ queryKey: [...accountKey, 'org', org.slug, 'cases'] });
  const onStale = (kind: 'save' | 'submit') => {
    setConflict(kind);
    // «Reload» waits for the head that won (detail.head moves past base).
    void refresh();
  };

  const save = useMutation({
    mutationFn: async (reason: string | undefined) => {
      setFailure(undefined);
      setNotice(undefined);
      clearNotice();
      const checked = checkDraft(draft);
      if (!checked.ok) return;
      try {
        const documents = links.map(({ role, evidenceKind, versionId }) => ({ role, evidenceKind, versionId }));
        const saved = await api<RevisionSavedResponse>(`${url}/revisions`, { method: 'POST', body: { expectedHeadRevisionId: base.id, content: checked.content, documents, ...(reason ? { reason } : {}) } });
        if (saved.status === 'unchanged') return setNotice({ kind: 'unchanged', headId: base.id, state: detail.state });
        // The form stays locked until the saved head is back: then the draft becomes it. If the case
        // cannot be read now, the draft stays as it is and the page says the read failed.
        // The notice is about the revision this save created (a save always returns the case to draft).
        setNotice({ kind: 'saved', number: saved.number, headId: saved.revisionId, state: 'draft' });
        const fresh = await refresh();
        if (fresh) reset(fresh.head);
        void invalidate();
      } catch (error) {
        if (isApiError(error, 409) && error.code === 'stale') onStale('save');
        else if (isApiError(error, 422) && error.code === 'reason_required') setAskReason(true);
        else {
          setFailure(error);
          // Sent, evaluated or withdrawn meanwhile: read again, the page says it takes no more edits and keeps what was written.
          if (isApiError(error, 409)) void refresh();
        }
      }
    },
  });
  const submit = useMutation({
    mutationFn: async () => {
      setNotice(undefined);
      clearNotice();
      const outcome = await api<SubmitCaseResponse>(`${url}/submit`, { method: 'POST', body: { expectedHeadRevisionId: base.id } });
      // About the revision the run was on, and the state the submission left: not whatever is read next.
      const submitted = outcome.outcome === 'submitted';
      setNotice({ kind: submitted ? 'submitted' : 'blockedNotice', headId: outcome.ruleRun.revisionId, state: submitted ? 'ready_for_evaluation' : 'draft' });
      await refresh();
      void invalidate();
    },
    onError: (error) => {
      if (isApiError(error, 409) && error.code === 'stale') onStale('submit');
    },
  });
  const busy = save.isPending || submit.isPending;

  function onSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const checked = checkDraft(draft);
    const found = new Map<string, 'invalid' | 'statusRequired' | 'badDate'>(checked.ok ? [] : checked.errors);
    for (const input of badDates(form.current)) found.set(input.dataset.path ?? '', 'badDate');
    setErrors(found);
    setInvalid(found.size > 0);
    if (closed) return;
    if (found.size > 0) return focusFirstInvalid(form.current);
    if (detail.permissions.saveNeedsReason) setAskReason(true);
    else save.mutate(undefined);
  }

  const edited = () => {
    setNotice(undefined);
    clearNotice();
  };
  const change: Change = (path, value) => {
    setDraft((current: unknown) => setAt(current, path, value));
    edited();
  };
  // On leaving a date control: what is no date is said at once, and counts as a change not saved.
  const checkDate = (path: string, bad: boolean) => {
    if (bad === (errors.get(path) === 'badDate')) return;
    const next = new Map(errors);
    if (bad) next.set(path, 'badDate');
    else next.delete(path);
    setErrors(next);
  };
  const addRow = (list: ListPath) => {
    const key = ++lastRowKey;
    setDraft((current: unknown) => setAt(current, list, [...((getAt(current, list) ?? []) as unknown[]), { ...BLANK_ROWS[list] }]));
    setRowKeys((keys) => ({ ...keys, [list]: [...keys[list], key] }));
    edited();
    return key;
  };
  const removeRow = (list: ListPath, index: number) => {
    setDraft((current: unknown) => setAt(current, list, ((getAt(current, list) ?? []) as unknown[]).filter((_, i) => i !== index)));
    setRowKeys((keys) => ({ ...keys, [list]: keys[list].filter((_, i) => i !== index) }));
    setErrors((current) => withoutRow(current, list, index));
    edited();
  };

  const readOnlyText =
    detail.state === 'withdrawn' ? t.readOnlyClosed
    : detail.evaluationInProgress ? t.readOnlyEvaluating
    : detail.approver?.userId === me.id ? t.readOnlyApprover
    : detail.state === 'in_approval' ? t.readOnlyInApproval
    : detail.state === 'review_approved' ? t.readOnlyApproved
    : t.readOnly;
  const panel = (
    <ReadinessPanel
      run={runOfHead}
      error={readiness.error ?? undefined}
      number={detail.head.number}
      dirty={dirty && !closed}
      lastRun={detail.lastRuleRun}
      documentName={documentName}
      notice={shown?.kind === 'submitted' || shown?.kind === 'blockedNotice' ? shown.kind : undefined}
      submit={
        detail.permissions.submit
          ? {
              onSubmit: () => submit.mutate(),
              pending: busy,
              // The form is not on the head that would be submitted: reload first.
              stale: conflict !== undefined || newer,
              error: submit.error && !(isApiError(submit.error, 409) && submit.error.code === 'stale') ? submit.error : undefined,
            }
          : undefined
      }
    />
  );

  if (!editable && !closed) {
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
      <Form ref={form} pending={busy} onSubmit={onSave} className="grid content-start gap-4" aria-label={t.tabs.content}>
        {conflict && (
          <div role="alert" className="grid gap-3 rounded-md border border-danger-border bg-danger-surface px-4 py-3 text-sm text-danger">
            <p className="font-medium">{conflict === 'save' ? t.staleTitle : t.staleSubmitTitle}</p>
            <p>{conflict === 'submit' ? t.staleSubmitText : closed ? t.staleTextClosed : t.staleText}</p>
            {closed && <p>{readOnlyText}</p>}
            <span className="flex flex-wrap items-center gap-3">
              <ReloadButton disabled={!newer} onClick={() => reset(detail.head)} />
              {!newer && <span className="text-xs">{t.reloading}</span>}
            </span>
          </div>
        )}
        {closed && !conflict && (
          <div role="status" className="grid gap-3 rounded-md border border-warning-border bg-warning-surface px-4 py-3 text-sm text-warning">
            <p className="font-medium">{t.closedTitle}</p>
            <p>{`${readOnlyText} ${t.closedText}`}</p>
            <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={() => reset(detail.head)}>
              {t.closedDiscard}
            </Button>
          </div>
        )}
        {!conflict && !closed && !busy && newer && (
          <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-info-border bg-info-surface px-4 py-3 text-sm text-info">
            <span>{fill(t.newerHead, { number: detail.head.number })}</span>
            <ReloadButton onClick={() => reset(detail.head)} />
          </div>
        )}
        {invalid && errors.size > 0 && <FormMessage tone="error">{t.invalidForm}</FormMessage>}
        {failure !== undefined && !closed && <FormMessage tone="error">{errorText(m, failure)}</FormMessage>}
        <Controls value={{ version: dateKey, closed, onLeave: checkDate }}>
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
                  <ListEditor key={group.list} spec={group} keys={rowKeys[group.list]} draft={draft} errors={errors} onChange={change} onAdd={addRow} onRemove={removeRow} />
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
        </Controls>
        <LinkedDocuments
          slug={org.slug}
          links={links}
          docs={docs}
          editable={!closed}
          onChange={(next) => {
            setLinks(next);
            edited();
          }}
        />
        <div data-save-bar className="sticky bottom-0 z-10 -mx-1 flex flex-wrap items-center justify-between gap-3 border-t bg-background px-1 py-3">
          <span role="status" className="text-sm text-muted-foreground">
            {save.isPending ? t.saving : dirty ? t.dirty : shown?.kind === 'saved' ? fill(t.saved, { number: shown.number ?? base.number }) : shown?.kind === 'unchanged' ? t.unchanged : fill(t.clean, { number: base.number })}
          </span>
          {!closed && <Button type="submit">{save.isPending ? t.saving : t.save}</Button>}
        </div>
      </Form>
      <div>{panel}</div>
      <CommandDialog
        command={askReason ? { title: t.reasonTitle, text: t.reasonText, submit: t.save, reason: true, extra: detail.state === 'evaluated' ? <FormMessage tone="info">{t.saveEvaluated}</FormMessage> : undefined, run: (reason) => save.mutateAsync(reason), onDone: () => undefined } : undefined}
        onClose={() => setAskReason(false)}
      />
    </div>
  );
}

function ReloadButton({ onClick, disabled = false }: { onClick: () => void; disabled?: boolean }) {
  const t = useMessages().app.cases;
  return (
    <Button type="button" variant="outline" size="sm" className="justify-self-start" disabled={disabled} onClick={onClick}>
      <RotateCcw aria-hidden data-icon="inline-start" />
      {t.reload}
    </Button>
  );
}

/** What the controls of the editor share: whether they only show what was written (`closed`); and the date ones, a version that draws them again and what to do when one is left. */
const Controls = createContext<{ version: number; closed: boolean; onLeave: (path: string, bad: boolean) => void }>({ version: 0, closed: false, onLeave: () => undefined });

/** One field of the draft, by its kind; a blank choice is null, as the contract reads it. */
function FieldControl({ spec, path, draft, errors, onChange }: { spec: FieldSpec; path: string; draft: unknown; errors: Errors; onChange: Change }) {
  const t = useMessages().app.cases;
  const { closed, ...dates } = use(Controls);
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
            <NativeSelect {...c} disabled={closed} value={text} onChange={(e) => onChange(path, e.target.value || null)}>
              {!kind.required && <option value="">{t.choose}</option>}
              {kind.options.map((o) => (
                <option key={o} value={o}>
                  {optionLabel(t, kind.set, o)}
                </option>
              ))}
            </NativeSelect>
          ) : kind.type === 'paragraph' ? (
            <Textarea {...c} readOnly={closed} value={text} onChange={(e) => onChange(path, e.target.value)} />
          ) : kind.type === 'date' ? (
            <Input {...c} readOnly={closed} key={dates.version} data-path={path} type="date" className="w-48" value={text} onChange={(e) => onChange(path, e.target.value)} onBlur={(e) => dates.onLeave(path, e.target.validity.badInput)} />
          ) : (
            <Input {...c} readOnly={closed} value={text} onChange={(e) => onChange(path, e.target.value)} />
          )
        }
      </Field>
    </div>
  );
}

const CONTROLS = 'input, select, textarea';

/**
 * A list of the content (immediate actions, batches, CAPA actions). Rows keep their key, so their
 * controls, focus and errors stay with them when another row goes. A new row takes the focus; after
 * removing one, the next row does, or «Add…» when it was the last.
 */
function ListEditor({
  spec,
  keys,
  draft,
  errors,
  onChange,
  onAdd,
  onRemove,
}: {
  spec: ListSpec;
  keys: number[];
  draft: unknown;
  errors: Errors;
  onChange: Change;
  onAdd: (list: ListPath) => number;
  onRemove: (list: ListPath, index: number) => void;
}) {
  const t = useMessages().app.cases;
  const { closed } = use(Controls);
  const id = useId();
  const container = useRef<HTMLDivElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const rows = (getAt(draft, spec.list) ?? []) as unknown[];
  const error = errors.get(spec.list);
  // React has committed a click's updates when the next frame runs (as focusFirstInvalid relies on).
  const focusLater = (find: () => HTMLElement | null | undefined) => requestAnimationFrame(() => find()?.focus());
  return (
    <div
      ref={container}
      role="group"
      aria-labelledby={`${id}-title`}
      aria-describedby={error ? `${id}-error` : undefined}
      data-invalid={error ? 'true' : undefined}
      tabIndex={-1}
      className="grid gap-3 rounded-md focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
    >
      <h3 id={`${id}-title`} className="text-sm font-medium">
        {t.fields[spec.list]}
      </h3>
      {rows.length === 0 && <p className="text-sm text-muted-foreground">{t.noRows[spec.list]}</p>}
      {rows.map((_, i) => {
        const rowLabel = pathLabel(t, `${spec.list}[${i}]`);
        return (
          <fieldset key={keys[i] ?? `row-${i}`} data-row={keys[i]} className="grid gap-3 rounded-md border p-4">
            <legend className="px-1 text-xs font-medium">{rowLabel}</legend>
            <div className="grid gap-4 sm:grid-cols-2">
              {spec.fields.map((f) => (
                <FieldControl key={f.path} spec={f} path={atRow(f.path, i)} draft={draft} errors={errors} onChange={onChange} />
              ))}
            </div>
            {!closed && <Button
              type="button"
              variant="ghost"
              size="sm"
              className="justify-self-start"
              aria-label={fill(t.removeRow, { row: rowLabel })}
              onClick={() => {
                onRemove(spec.list, i);
                focusLater(() => container.current?.querySelectorAll('[data-row]')[i]?.querySelector<HTMLElement>(CONTROLS) ?? addButton.current);
              }}
            >
              <X aria-hidden data-icon="inline-start" />
              {t.remove}
            </Button>}
          </fieldset>
        );
      })}
      {error && (
        <p id={`${id}-error`} className="text-xs text-danger">
          {t.invalidField}
        </p>
      )}
      {!closed && <Button
        ref={addButton}
        type="button"
        variant="outline"
        size="sm"
        className="justify-self-start"
        onClick={() => {
          const key = onAdd(spec.list);
          focusLater(() => container.current?.querySelector(`[data-row="${key}"]`)?.querySelector<HTMLElement>(CONTROLS));
        }}
      >
        <Plus aria-hidden data-icon="inline-start" />
        {t.addRow[spec.list]}
      </Button>}
    </div>
  );
}