import type { UseQueryResult } from '@tanstack/react-query';
import { ContentSkeleton } from '~/components/page-skeleton';
import { Button } from '~/components/ui/button';
import { useMessages, type Messages } from '~/i18n';
import { isApiError } from '../api.ts';

/** What a page is about, to say what was not found (never whether it exists somewhere else). */
type Resource = keyof Messages['app']['pageError']['notFound'];

/** A page, or a section under the page's own title, whose data the API refused or could not give: why, and a retry when it may help. */
export function PageError({ error, onRetry, resource = 'page', section = false }: { error: unknown; onRetry?: () => void; resource?: Resource; section?: boolean }) {
  const Title = section ? 'h2' : 'h1';
  const m = useMessages().app.pageError;
  const [title, text, retry] =
    isApiError(error, 404) ? [m.notFound[resource].title, m.notFound[resource].text, false]
    : isApiError(error, 403) && error.code === 'organization_suspended' ? [m.suspendedTitle, m.suspendedText, false]
    : isApiError(error, 409) && error.code === 'not_verifiable' ? [m.notVerifiableTitle, m.notVerifiableText, false]
    : isApiError(error, 403) ? [m.forbiddenTitle, m.forbiddenText, false]
    : [m.errorTitle, m.errorText, true];
  return (
    <div role="alert" className="rounded-lg border px-6 py-12 text-center">
      <Title className="text-xl font-medium tracking-tight">{title}</Title>
      <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">{text}</p>
      {retry && onRetry && (
        <Button variant="outline" className="mt-6" onClick={onRetry}>
          {m.retry}
        </Button>
      )}
    </div>
  );
}

/**
 * A read with nothing to show yet: loading, or why it could not be read. Only without data: once read,
 * a page keeps it whatever a later read says (RefreshFailed, load-error.tsx), and the query client
 * takes it away when the access was withdrawn (query-client.ts).
 */
export function ReadPending({ query, resource, section }: { query: Pick<UseQueryResult, 'error' | 'refetch'>; resource?: Resource; section?: boolean }) {
  return query.error ? <PageError error={query.error} resource={resource} section={section} onRetry={() => void query.refetch()} /> : <ContentSkeleton />;
}
