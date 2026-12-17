import { passwordChangeRequest, type PasswordChangeRequest } from '@mezq/contracts/auth';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { PageHeader } from '~/components/page-header';
import { Button } from '~/components/ui/button';
import { Input } from '~/components/ui/input';
import { useMessages } from '~/i18n';
import { api, isApiError } from '../api.ts';
import { TotpField } from '../auth/totp-field.tsx';
import { errorText } from '../errors.ts';
import { passwordFits, validate } from '../forms.ts';
import { announceSessionChange, SESSION_KEY } from '../session.ts';

/**
 * `/app/account/password` (IDN-D8): the current password and a TOTP code re-authenticate the
 * change. Every session ends, this one included, before Auth sets the new password; if Auth then
 * refuses it (or the change is fenced), the sessions stay ended and the old password stays.
 */
export default function ChangePassword() {
  const m = useMessages();
  const t = m.app.account;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [values, setValues] = useState({ currentPassword: '', newPassword: '', repeat: '', code: '' });
  const [invalid, setInvalid] = useState(new Set<string>());

  const leave = async (notice: 'passwordChanged' | 'passwordUnchanged') => {
    await navigate('/app/login', { replace: true, state: { notice } });
    queryClient.clear();
    announceSessionChange();
  };
  const change = useMutation({
    mutationFn: (body: PasswordChangeRequest) => api('/api/auth/password', { method: 'POST', body }),
    onSuccess: () => leave('passwordChanged'),
    onError: async (error) => {
      setValues((v) => ({ ...v, code: '' }));
      // Refused after the sessions were ended (a policy refusal, a fenced change): this one is gone too.
      if (isApiError(error, 422) || isApiError(error, 409)) {
        const session = await queryClient.fetchQuery({ queryKey: SESSION_KEY, staleTime: 0 });
        if (!session) await leave('passwordUnchanged');
      }
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const checked = validate(passwordChangeRequest, { currentPassword: values.currentPassword, newPassword: values.newPassword, code: values.code.trim() });
    const fields = checked.ok ? new Set<string>() : checked.fields;
    if (!passwordFits(values.newPassword)) fields.add('newPassword');
    if (values.repeat !== values.newPassword) fields.add('repeat');
    setInvalid(fields);
    if (checked.ok && fields.size === 0) change.mutate(checked.data);
    else focusFirstInvalid(event.currentTarget);
  }

  const failure = change.error && (isApiError(change.error, 401) ? t.invalid : errorText(m, change.error));
  return (
    <>
      <PageHeader title={t.title} description={t.description} />
      <form noValidate onSubmit={submit} className="mt-8 grid max-w-md gap-5">
        {failure && <FormMessage tone="error">{failure}</FormMessage>}
        <Field label={t.current} error={invalid.has('currentPassword') ? m.auth.fields.currentPassword : undefined}>
          {(c) => (
            <Input {...c} type="password" autoComplete="current-password" value={values.currentPassword} onChange={(e) => setValues({ ...values, currentPassword: e.target.value })} />
          )}
        </Field>
        <Field label={t.password} hint={m.auth.recover.passwordHint} error={invalid.has('newPassword') ? m.auth.fields.newPassword : undefined}>
          {(c) => <Input {...c} type="password" autoComplete="new-password" value={values.newPassword} onChange={(e) => setValues({ ...values, newPassword: e.target.value })} />}
        </Field>
        <Field label={t.repeat} error={invalid.has('repeat') ? m.auth.recover.mismatch : undefined}>
          {(c) => <Input {...c} type="password" autoComplete="new-password" value={values.repeat} onChange={(e) => setValues({ ...values, repeat: e.target.value })} />}
        </Field>
        <TotpField label={t.code} value={values.code} onChange={(code) => setValues({ ...values, code })} error={invalid.has('code') ? m.auth.fields.code : undefined} />
        <Button type="submit" className="justify-self-start" disabled={change.isPending}>
          {t.submit}
        </Button>
      </form>
    </>
  );
}
