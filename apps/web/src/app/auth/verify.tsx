import { mfaVerifyRequest, type AuthStepResponse, type MfaVerifyRequest } from '@mezq/contracts/auth';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router';
import { focusFirstInvalid, FormMessage } from '~/components/field';
import { Form } from '~/components/form';
import { PageSkeleton } from '~/components/page-skeleton';
import { Button } from '~/components/ui/button';
import { useMessages } from '~/i18n';
import { api, isApiError } from '../api.ts';
import { errorText } from '../errors.ts';
import { validate } from '../forms.ts';
import { announceSessionChange, useSession, useSessionChanges } from '../session.ts';
import { AuthPage } from './auth-page.tsx';
import { TotpField } from './totp-field.tsx';
import { afterStep, readFlow } from './flow.ts';

export default function Verify() {
  const m = useMessages();
  const t = m.auth.verify;
  const navigate = useNavigate();
  const flow = readFlow(useLocation().state);
  const queryClient = useQueryClient();
  const session = useSession();
  // Another tab may finish (or replace) this pending sign-in; this page follows it.
  useSessionChanges();
  const [code, setCode] = useState('');
  const [invalid, setInvalid] = useState(false);

  const verify = useMutation({
    mutationFn: (body: MfaVerifyRequest) => api<AuthStepResponse>('/api/auth/mfa/verify', { method: 'POST', body }),
    onSuccess: ({ state }) => {
      queryClient.clear();
      announceSessionChange();
      void navigate(afterStep(state, flow.next), { replace: true });
    },
    onError: () => setCode(''),
  });

  if (session.isPending) return <PageSkeleton />;
  // Only a session waiting for its TOTP belongs here; a finished verification has navigated away.
  if (!verify.isSuccess && session.data && session.data.state !== 'mfa_verify') return <Navigate to={afterStep(session.data.state, flow.next)} replace state={{ next: flow.next }} />;

  const expired = session.data === null || (verify.error && isApiError(verify.error) && verify.error.code === 'unauthenticated');
  if (expired) {
    return (
      <AuthPage title={t.title}>
        <div className="grid gap-5">
          <FormMessage tone="error">{t.expired}</FormMessage>
          <Link to="/app/login" state={{ next: flow.next }} className="justify-self-start text-sm text-link underline underline-offset-4 hover:decoration-2">
            {t.restart}
          </Link>
        </div>
      </AuthPage>
    );
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const checked = validate(mfaVerifyRequest, { code: code.trim() });
    setInvalid(!checked.ok);
    if (checked.ok) verify.mutate(checked.data);
    else focusFirstInvalid(event.currentTarget);
  }

  const failure = verify.error && (isApiError(verify.error, 401) ? t.invalid : errorText(m, verify.error));
  return (
    <AuthPage title={t.title} text={t.text}>
      <Form pending={verify.isPending} onSubmit={submit} className="grid gap-5">
        {failure && <FormMessage tone="error">{failure}</FormMessage>}
        <TotpField label={t.code} value={code} onChange={setCode} error={invalid ? m.auth.fields.code : undefined} />
        <Button type="submit" size="lg">
          {t.submit}
        </Button>
      </Form>
    </AuthPage>
  );
}
