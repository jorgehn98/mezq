import type { UseInfiniteQueryResult } from '@tanstack/react-query';
import { Button } from '~/components/ui/button';
import { fill, useLocale, useMessages } from '~/i18n';
import { formatNumber } from './format.ts';
import { LoadError } from './load-error.tsx';

/** How much of a list is shown, and the next page on request; one that fails is said here, and only that page is asked for again. */
export function LoadMore({ query, shown, total }: { query: UseInfiniteQueryResult; shown: number; total: number }) {
  const m = useMessages().app;
  const locale = useLocale();
  if (total === 0) return null;
  return (
    <div className="grid gap-3">
      {query.isFetchNextPageError && <LoadError text={m.pageError.loadMoreFailed} onRetry={() => void query.fetchNextPage()} />}
      <div className="flex items-center justify-between gap-4 text-sm text-muted-foreground">
        <span>{fill(m.shown, { shown: formatNumber(locale, shown), total: formatNumber(locale, total) })}</span>
        {query.hasNextPage && !query.isFetchNextPageError && (
          <Button variant="outline" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
            {m.loadMore}
          </Button>
        )}
      </div>
    </div>
  );
}
