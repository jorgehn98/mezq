import { Button } from '~/components/ui/button';
import { useMessages } from '~/i18n';
import { isApiError } from '../api.ts';

/** A page whose data the API refused or could not give: why, and a retry when it may help. */
export function PageError({ error, onRetry, notFound }: { error: unknown; onRetry?: () => void; notFound?: { title: string; text: string } }) {
  const m = useMessages().app.pageError;
  const [title, text, retry] =
    isApiError(error, 404) ? [notFound?.title ?? m.notFoundTitle, notFound?.text ?? m.notFoundText, false]
    : isApiError(error, 403) && error.code === 'organization_suspended' ? [m.suspendedTitle, m.suspendedText, false]
    : isApiError(error, 403) ? [m.forbiddenTitle, m.forbiddenText, false]
    : [m.errorTitle, m.errorText, true];
  return (
    <div role="alert" className="rounded-lg border px-6 py-12 text-center">
      <h1 className="text-xl font-medium tracking-tight">{title}</h1>
      <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">{text}</p>
      {retry && onRetry && (
        <Button variant="outline" className="mt-6" onClick={onRetry}>
          {m.retry}
        </Button>
      )}
    </div>
  );
}
