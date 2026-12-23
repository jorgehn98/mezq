import { recoveryConfirmRequest, recoveryRequest, type RecoveryConfirmRequest, type RecoveryRequest } from '@mezq/contracts/auth';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Form } from '~/components/form';
import { Button } from '~/components/ui/button';
import { Input } from '~/components/ui/input';
import { useMessages } from '~/i18n';
import { api, isApiError } from '../api.ts';
import { errorText } from '../errors.ts';
import { announceSessionChange } from '../session.ts';
import { passwordFits, validate } from '../forms.ts';
import { AuthPage } from './auth-page.tsx';
import { useLinkFragment } from './link-fragment.ts';
import { TotpField } from './totp-field.tsx';

const linkClass = 'justify-self-start text-sm text-link underline underline-offset-4 hover:decoration-2';

/**
 * `/app/recover`: asks for a recovery link, or, opened from one (`#token=…`, plus `&totp=1` when
 * the account has TOTP, IDN-D8), sets the new password.
 */
export default function Recover() {
  const link = useLinkFragment().params;
  const token = link?.get('token');
  // "Ask for a new link" leaves this one behind until another arrives.
  const [dropped, setDropped] = useState<string>();
  return token && token !== dropped ? (
    <ConfirmRecovery key={token} token={token} totp={link?.get('totp') === '1'} onRestart={() => setDropped(token)} />
  ) : (
    <RequestRecovery />
  );
}

function RequestRecovery() {
  const m = useMessages();
  const t = m.auth.recover;
  const [email, setEmail] = useState('');
  const [invalid, setInvalid] = useState(false);
  const request = useMutation({ mutationFn: (body: RecoveryRequest) => api('/api/auth/recovery', { method: 'POST', body }) });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const checked = validate(recoveryRequest, { email });
    setInvalid(!checked.ok);
    if (checked.ok) request.mutate(checked.data);
    else focusFirstInvalid(event.currentTarget);
  }

  return (
    <AuthPage title={t.requestTitle} text={t.requestText}>
      {request.isSuccess ? (
        <div className="grid gap-5">
          <FormMessage tone="success">{t.sent}</FormMessage>
          <Link to="/app/login" className={linkClass}>
            {m.auth.signIn.title}
          </Link>
        </div>
      ) : (
        <Form pending={request.isPending} onSubmit={submit} className="grid gap-5">
          {request.error && <FormMessage tone="error">{errorText(m, request.error)}</FormMessage>}
          <Field label={t.email} error={invalid ? m.auth.fields.email : undefined}>
            {(control) => <Input {...control} type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />}
          </Field>
          <Button type="submit" size="lg">
            {t.send}
          </Button>
          <Link to="/app/login" className={linkClass}>
            {m.auth.signIn.title}
          </Link>
        </Form>
      )}
    </AuthPage>
  );
}

function ConfirmRecovery({ token, totp, onRestart }: { token: string; totp: boolean; onRestart: () => void }) {
  const m = useMessages();
  const t = m.auth.recover;
  const [values, setValues] = useState({ password: '', repeat: '', code: '' });
  const [invalid, setInvalid] = useState(new Set<string>());
  const confirm = useMutation({
    mutationFn: (body: RecoveryConfirmRequest) => api('/api/auth/recovery/confirm', { method: 'POST', body }),
    // Every session of the account ended, this browser's cookie too: other tabs must notice now. A
    // password refused, or an Auth that did not answer, may have come after they were ended.
    onSuccess: () => announceSessionChange(),
    onError: (error) => {
      if (isApiError(error, 422) || isApiError(error, 409) || isApiError(error, 503)) announceSessionChange();
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const checked = validate(recoveryConfirmRequest, { token, password: values.password, ...(totp ? { code: values.code.trim() } : {}) });
    const fields = checked.ok ? new Set<string>() : checked.fields;
    if (totp && !/^\d{6}$/.test(values.code.trim())) fields.add('code');
    if (!passwordFits(values.password)) fields.add('password');
    if (values.repeat !== values.password) fields.add('repeat');
    setInvalid(fields);
    if (checked.ok && fields.size === 0) confirm.mutate(checked.data);
    else focusFirstInvalid(form);
  }

  if (confirm.isSuccess) {
    return (
      <AuthPage title={t.confirmTitle}>
        <div className="grid gap-5">
          <FormMessage tone="success">{t.done}</FormMessage>
          <Link to="/app/login" className={linkClass}>
            {m.auth.signIn.title}
          </Link>
        </div>
      </AuthPage>
    );
  }

  // A malformed token is as useless as a spent one. The link is spent before Auth is asked (IDN-D8): a
  // password refused (422) or an Auth that did not answer (503) spent it. An account in use (409) or
  // too many attempts (429) did not; any other failure may have.
  const refused = isApiError(confirm.error, 422) || isApiError(confirm.error, 503);
  const unspent = isApiError(confirm.error, 409) || isApiError(confirm.error, 429);
  const spent = refused || !recoveryConfirmRequest.shape.token.safeParse(token).success || isApiError(confirm.error, 400);
  const again = (
    <Button type="button" variant="outline" className="justify-self-start" onClick={onRestart}>
      {t.requestAgain}
    </Button>
  );
  return (
    <AuthPage title={t.confirmTitle} text={t.confirmText}>
      {spent ? (
        <div className="grid gap-5">
          <FormMessage tone="error">{refused ? `${errorText(m, confirm.error)} ${t.spent}` : t.invalid}</FormMessage>
          {again}
        </div>
      ) : (
        <Form pending={confirm.isPending} onSubmit={submit} className="grid gap-5">
          {confirm.error && (
            <div className="grid gap-3">
              <FormMessage tone="error">{unspent ? errorText(m, confirm.error) : `${errorText(m, confirm.error)} ${t.maybeSpent}`}</FormMessage>
              {!unspent && again}
            </div>
          )}
          <Field label={t.password} hint={t.passwordHint} error={invalid.has('password') ? m.auth.fields.newPassword : undefined}>
            {(control) => (
              <Input {...control} type="password" autoComplete="new-password" value={values.password} onChange={(e) => setValues({ ...values, password: e.target.value })} />
            )}
          </Field>
          <Field label={t.repeat} error={invalid.has('repeat') ? t.mismatch : undefined}>
            {(control) => (
              <Input {...control} type="password" autoComplete="new-password" value={values.repeat} onChange={(e) => setValues({ ...values, repeat: e.target.value })} />
            )}
          </Field>
          {totp && <TotpField label={t.code} value={values.code} onChange={(code) => setValues({ ...values, code })} error={invalid.has('code') ? m.auth.fields.code : undefined} />}
          <Button type="submit" size="lg">
            {t.submit}
          </Button>
        </Form>
      )}
    </AuthPage>
  );
}
