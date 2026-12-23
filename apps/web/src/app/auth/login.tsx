import { loginRequest, type AuthStepResponse, type LoginRequest } from '@mezq/contracts/auth';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Form } from '~/components/form';
import { PageSkeleton } from '~/components/page-skeleton';
import { Button } from '~/components/ui/button';
import { Input } from '~/components/ui/input';
import { useMessages } from '~/i18n';
import { api, isApiError } from '../api.ts';
import { errorText } from '../errors.ts';
import { validate } from '../forms.ts';
import { announceSessionChange, useSession } from '../session.ts';
import { AuthPage } from './auth-page.tsx';
import { afterStep, readFlow } from './flow.ts';

export default function Login() {
  const m = useMessages();
  const t = m.auth.signIn;
  const navigate = useNavigate();
  const flow = readFlow(useLocation().state);
  const queryClient = useQueryClient();
  const session = useSession();
  const [values, setValues] = useState({ email: '', password: '' });
  const [invalid, setInvalid] = useState(new Set<string>());

  const login = useMutation({
    mutationFn: (body: LoginRequest) => api<AuthStepResponse>('/api/auth/login', { method: 'POST', body }),
    onSuccess: ({ state }) => {
      // Another account may have been signed in here: nothing of it stays in the cache.
      queryClient.clear();
      // The cookie changed already (the previous session ended), whatever step comes next: other tabs
      // must stop showing the previous account's data now, not once the TOTP is done.
      announceSessionChange();
      void navigate(afterStep(state, flow.next), { state: { next: flow.next } });
    },
    onError: () => setValues((v) => ({ ...v, password: '' })),
  });

  if (session.isPending) return <PageSkeleton />;
  // Already signed in: straight to where the user was going.
  if (session.data?.state === 'active' && !login.isSuccess) return <Navigate to={afterStep('active', flow.next)} replace />;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const checked = validate(loginRequest, values);
    setInvalid(checked.ok ? new Set() : checked.fields);
    if (checked.ok) login.mutate(checked.data);
    else focusFirstInvalid(event.currentTarget);
  }

  const notice =
    flow.notice &&
    { ended: t.ended, signedOut: t.signedOut, invite: t.inviteHint, passwordChanged: t.passwordChanged, passwordUnchanged: t.passwordUnchanged, passwordUnknown: t.passwordUnknown }[flow.notice];
  const failure = login.error && (isApiError(login.error, 401) ? t.invalid : errorText(m, login.error));

  return (
    <AuthPage title={t.title} text={t.text}>
      <Form pending={login.isPending} onSubmit={submit} className="grid gap-5">
        {notice && !failure && <FormMessage tone="info">{notice}</FormMessage>}
        {failure && <FormMessage tone="error">{failure}</FormMessage>}
        <Field label={t.email} error={invalid.has('email') ? m.auth.fields.email : undefined}>
          {(control) => (
            <Input {...control} type="email" autoComplete="username" required value={values.email} onChange={(e) => setValues({ ...values, email: e.target.value })} />
          )}
        </Field>
        <Field label={t.password} error={invalid.has('password') ? m.auth.fields.password : undefined}>
          {(control) => (
            <Input
              {...control}
              type="password"
              autoComplete="current-password"
              required
              value={values.password}
              onChange={(e) => setValues({ ...values, password: e.target.value })}
            />
          )}
        </Field>
        <Button type="submit" size="lg">
          {t.submit}
        </Button>
        <Link to="/app/recover" className="justify-self-start text-sm text-link underline underline-offset-4 hover:decoration-2">
          {t.forgot}
        </Link>
      </Form>
    </AuthPage>
  );
}
