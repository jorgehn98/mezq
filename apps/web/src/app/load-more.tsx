import type { UseInfiniteQueryResult } from '@tanstack/react-query';
import { Button } from '~/components/ui/button';
import { fill, useLocale, useMessages } from '~/i18n';
import { formatNumber } from './format.ts';

/** How much of a list is shown, and the next page on request. */
export function LoadMore({ query, shown, total }: { query: UseInfiniteQueryResult; shown: number; total: number }) {
  const m = useMessages().app;
  const locale = useLocale();
  if (total === 0) return null;
  return (
    <div className="flex items-center justify-between gap-4 text-sm text-muted-foreground">
      <span>{fill(m.shown, { shown: formatNumber(locale, shown), total: formatNumber(locale, total) })}</span>
      {query.hasNextPage && (
        <Button variant="outline" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
          {m.loadMore}
        </Button>
      )}
    </div>
  );
}
