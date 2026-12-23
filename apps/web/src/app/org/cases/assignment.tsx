import type { CaseDetail } from '@mezq/contracts/cases';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Field } from '~/components/field';
import { LoadError } from '../../load-error.tsx';
import { NativeSelect } from '~/components/ui/input';
import { useMessages } from '~/i18n';
import { useAccountKey } from '../../account.ts';
import { listAssignees } from './data.ts';

/**
 * The reviewer and approver chosen in the reassignment dialog, starting from the case's own each
 * time it opens. The candidates are the API's (active members with a writing role); the approver
 * needs qa_approver. The core checks everything again (CAS-D8).
 */
export function useAssignment(slug: string, detail: CaseDetail | undefined, open: boolean) {
  const accountKey = useAccountKey();
  const assignees = useQuery({ queryKey: [...accountKey, 'org', slug, 'cases', 'assignees'], queryFn: () => listAssignees(slug), enabled: open });
  const initial = { reviewer: detail?.reviewer?.userId ?? '', approver: detail?.approver?.userId ?? '' };
  const [values, setValues] = useState(initial);
  const [opened, setOpened] = useState(false);
  const [invalid, setInvalid] = useState<'reviewer' | 'same'>();
  if (open !== opened) {
    setOpened(open);
    if (open) {
      setValues(initial);
      setInvalid(undefined);
    }
  }
  return {
    values,
    setValues,
    invalid,
    /** Who can be chosen; undefined until the list is read. */
    candidates: assignees.data?.items,
    failed: assignees.error !== null && !assignees.data,
    retry: () => void assignees.refetch(),
    valid: () => {
      // Nobody is confirmed from a list that was not read.
      if (!assignees.data) return false;
      const problem = values.reviewer === '' ? 'reviewer' : values.reviewer === values.approver ? 'same' : undefined;
      setInvalid(problem);
      return problem === undefined;
    },
    body: () => ({ reviewerUserId: values.reviewer, approverUserId: values.approver || null }),
  };
}

export function AssignmentFields({ state }: { state: ReturnType<typeof useAssignment> }) {
  const m = useMessages();
  const t = m.app.cases.actions;
  const { values, setValues, invalid } = state;
  if (!state.candidates) {
    return state.failed ? (
      <LoadError text={t.peopleFailed} onRetry={state.retry} />
    ) : (
      <p role="status" className="text-sm text-muted-foreground">
        {m.common.loading}
      </p>
    );
  }
  const candidates = state.candidates;
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label={t.reviewer} error={invalid === 'reviewer' ? m.apiErrors.invalid_reviewer : undefined}>
        {(c) => (
          <NativeSelect {...c} value={values.reviewer} onChange={(e) => setValues({ ...values, reviewer: e.target.value })}>
            <option value="" disabled>
              {m.app.cases.choose}
            </option>
            {candidates.map((a) => (
              <option key={a.userId} value={a.userId}>
                {a.displayName}
              </option>
            ))}
          </NativeSelect>
        )}
      </Field>
      <Field label={t.approver} error={invalid === 'same' ? t.same : undefined}>
        {(c) => (
          <NativeSelect {...c} value={values.approver} onChange={(e) => setValues({ ...values, approver: e.target.value })}>
            <option value="">{t.noApprover}</option>
            {candidates
              .filter((a) => a.roles.includes('qa_approver'))
              .map((a) => (
                <option key={a.userId} value={a.userId}>
                  {a.displayName}
                </option>
              ))}
          </NativeSelect>
        )}
      </Field>
    </div>
  );
}