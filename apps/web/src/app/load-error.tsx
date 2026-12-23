import type { UseInfiniteQueryResult, UseQueryResult } from '@tanstack/react-query';
import { Button } from '~/components/ui/button';
import { useMessages } from '~/i18n';

/** A read that failed, said in place, with a retry (DESIGN.md §9). */
export function LoadError({ text, onRetry }: { text: string; onRetry: () => void }) {
  const m = useMessages();
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-danger-border bg-danger-surface px-3 py-2 text-sm text-danger">
      <span>{text}</span>
      <Button type="button" variant="outline" size="sm" onClick={onRetry}>
        {m.app.retry}
      </Button>
    </div>
  );
}

/**
 * Above what a page already shows, when reading it again failed: the data stays and this says it may
 * not be the latest. A list's failed next page is said where it was asked for (load-more.tsx).
 */
export function RefreshFailed({ query }: { query: Pick<UseQueryResult, 'data' | 'error' | 'refetch'> & Partial<Pick<UseInfiniteQueryResult, 'isFetchNextPageError'>> }) {
  const m = useMessages();
  if (!query.error || query.data === undefined || query.isFetchNextPageError) return null;
  return <LoadError text={m.app.pageError.refreshFailed} onRetry={() => void query.refetch()} />;
}
