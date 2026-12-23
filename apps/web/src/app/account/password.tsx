import { passwordChangeRequest, type PasswordChangeRequest } from '@mezq/contracts/auth';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { use, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Form } from '~/components/form';
import { PageHeader } from '~/components/page-header';
import { Button } from '~/components/ui/button';
import { Input } from '~/components/ui/input';
import { AskToLose } from '../leave-guard.tsx';
import { useMessages } from '~/i18n';
import { api, isApiError } from '../api.ts';
import { TotpField } from '../auth/totp-field.tsx';
import { errorText } from '../errors.ts';
import { passwordFits, validate } from '../forms.ts';
import { announceSessionChange, readSession } from '../session.ts';
import { signOutOrAsk, UnsavedChangesContext } from '../unsaved.ts';

/**
 * `/app/account/password` (IDN-D8): the current password and a TOTP code re-authenticate the
 * change. Every session ends, this one included, before Auth sets the new password; if Auth then
 * refuses it (or the change is fenced), the sessions stay ended and the old password stays; if Auth
 * does not answer, nobody knows which password holds, and the login says what to try. Uploads on
 * their way would be cut with the session, so with any the change is asked about before it is sent.
 */
export default function ChangePassword() {
  const m = useMessages();
  const t = m.app.account;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [values, setValues] = useState({ currentPassword: '', newPassword: '', repeat: '', code: '' });
  const [invalid, setInvalid] = useState(new Set<string>());
  // The change waiting for the user to accept that the uploads are cut.
  const [asking, setAsking] = useState<PasswordChangeRequest>();

  const unsaved = use(UnsavedChangesContext);
  const leave = async (notice: 'passwordChanged' | 'passwordUnchanged' | 'passwordUnknown') => {
    // The server has ended the session already: nothing holds the way to the login back.
    unsaved.end();
    await navigate('/app/login', { replace: true, state: { notice } });
    queryClient.clear();
    announceSessionChange();
  };
  const change = useMutation({
    mutationFn: (body: PasswordChangeRequest) => api('/api/auth/password', { method: 'POST', body }),
    onSuccess: () => leave('passwordChanged'),
    onError: async (error) => {
      setValues((v) => ({ ...v, code: '' }));
      // Refused secrets (401) and a wait (429) end nothing. Anything else may have come after the
      // sessions were ended: if this one is gone, so did the others. Asked apart from the shell's own
      // read, which would send the user to the login saying only that the session ended.
      if (isApiError(error, 401) || isApiError(error, 429)) return;
      const gone = await readSession(true).then(
        () => false,
        (refusal: unknown) => isApiError(refusal, 401),
      );
      if (gone) await leave(isApiError(error, 422) || isApiError(error, 409) ? 'passwordUnchanged' : 'passwordUnknown');
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const checked = validate(passwordChangeRequest, { currentPassword: values.currentPassword, newPassword: values.newPassword, code: values.code.trim() });
    const fields = checked.ok ? new Set<string>() : checked.fields;
    if (!passwordFits(values.newPassword)) fields.add('newPassword');
    if (values.repeat !== values.newPassword) fields.add('repeat');
    setInvalid(fields);
    if (checked.ok && fields.size === 0) signOutOrAsk(unsaved, () => setAsking(checked.data), () => change.mutate(checked.data));
    else focusFirstInvalid(event.currentTarget);
  }

  const failure = change.error && (isApiError(change.error, 401) ? t.invalid : errorText(m, change.error));
  return (
    <>
      <PageHeader title={t.title} description={t.description} />
      <Form pending={change.isPending} onSubmit={submit} className="mt-8 grid max-w-md gap-5">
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
        <Button type="submit" className="justify-self-start">
          {t.submit}
        </Button>
      </Form>
      <AskToLose
        question={asking && { title: m.app.unsaved.uploadsTitle, text: t.uploadsCut, stay: m.app.unsaved.keepUploading, leave: t.submit }}
        onStay={() => setAsking(undefined)}
        onLeave={() => {
          setAsking(undefined);
          if (asking) change.mutate(asking);
        }}
      />
    </>
  );
}
