import { LOCALES } from '@mezq/contracts';
import { CASE_WRITERS, createCaseRequest, type CaseCreatedResponse } from '@mezq/contracts/cases';
import { holdsAny } from '@mezq/contracts/orgs';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Form } from '~/components/form';
import { PageHeader } from '~/components/page-header';
import { Button } from '~/components/ui/button';
import { Input, NativeSelect } from '~/components/ui/input';
import { useLocale, useMessages } from '~/i18n';
import { useAccount, useAccountKey } from '../../account.ts';
import { api, ApiError } from '../../api.ts';
import { errorText } from '../../errors.ts';
import { LoadError } from '../../load-error.tsx';
import { useOrganization } from '../context.ts';
import { PageError } from '../page-error.tsx';
import { pathOf } from './fields.ts';
import { casesBase, listAssignees } from './data.ts';

/** `/app/o/:slug/cases/new`: a new deviation case from its header; the editor takes the rest (CAS-D3). */
export default function NewCase() {
  const m = useMessages();
  const t = m.app.cases;
  const org = useOrganization();
  const me = useAccount();
  const locale = useLocale();
  const navigate = useNavigate();
  const accountKey = useAccountKey();
  const queryClient = useQueryClient();
  const form = useRef<HTMLFormElement>(null);
  const canCreate = holdsAny(org.roles, CASE_WRITERS);
  const [values, setValues] = useState({ title: '', externalReference: '', language: locale, approverUserId: '' });
  const [invalid, setInvalid] = useState(new Set<string>());
  const assignees = useQuery({ queryKey: [...accountKey, 'org', org.slug, 'cases', 'assignees'], queryFn: () => listAssignees(org.slug), enabled: canCreate });
  const create = useMutation({
    mutationFn: (body: unknown) => api<CaseCreatedResponse>(casesBase(org.slug), { method: 'POST', body }),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: [...accountKey, 'org', org.slug, 'cases'] });
      void navigate(`/app/o/${org.slug}/cases/${created.caseId}`);
    },
  });

  if (!canCreate) return <PageError error={new ApiError(403, 'forbidden')} />;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const body = {
      content: { header: { title: values.title, externalReference: values.externalReference, language: values.language } },
      approverUserId: values.approverUserId || null,
    };
    const checked = createCaseRequest.safeParse(body);
    const fields = new Set(checked.success ? [] : checked.error.issues.map((i) => pathOf(i.path)));
    setInvalid(fields);
    if (checked.success) create.mutate(body);
    else focusFirstInvalid(form.current);
  }

  // Whoever creates the case reviews it, so they are never its approver (CAS-D8).
  const approvers = (assignees.data?.items ?? []).filter((a) => a.roles.includes('qa_approver') && a.userId !== me.id);
  const set = (key: keyof typeof values) => (e: { target: { value: string } }) => setValues({ ...values, [key]: e.target.value });
  return (
    <>
      <Link to={`/app/o/${org.slug}/cases`} className="mb-4 inline-flex items-center gap-1.5 text-sm text-link underline-offset-4 hover:underline">
        <ArrowLeft aria-hidden className="size-4" />
        {t.back}
      </Link>
      <PageHeader title={t.newTitle} description={t.newDescription} />
      <Form ref={form} pending={create.isPending} onSubmit={submit} className="mt-6 grid max-w-[38rem] gap-4">
        {create.error && <FormMessage tone="error">{errorText(m, create.error)}</FormMessage>}
        <Field label={t.fields['header.title']} error={invalid.has('content.header.title') ? t.invalidField : undefined}>
          {(c) => <Input {...c} value={values.title} onChange={set('title')} />}
        </Field>
        <Field label={t.fields['header.externalReference']} error={invalid.has('content.header.externalReference') ? t.invalidField : undefined}>
          {(c) => <Input {...c} value={values.externalReference} onChange={set('externalReference')} />}
        </Field>
        <Field label={t.fields['header.language']}>
          {(c) => (
            <NativeSelect {...c} className="w-56" value={values.language} onChange={set('language')}>
              {LOCALES.map((l) => (
                <option key={l} value={l}>
                  {t.options.languages[l]}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>
        {assignees.error && !assignees.data && <LoadError text={t.approversFailed} onRetry={() => void assignees.refetch()} />}
        <Field label={t.approver} hint={t.approverHint}>
          {(c) => (
            <NativeSelect {...c} disabled={!assignees.data} value={values.approverUserId} onChange={set('approverUserId')}>
              <option value="">{t.noApprover}</option>
              {approvers.map((a) => (
                <option key={a.userId} value={a.userId}>
                  {a.displayName}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>
        <div>
          <Button type="submit" size="lg">
            {t.create}
          </Button>
        </div>
      </Form>
    </>
  );
}