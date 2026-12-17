import { Skeleton } from '~/components/ui/skeleton';
import { useMessages } from '~/i18n';

/** Loading state shaped like the app shell, so the layout does not jump when it arrives. */
export function PageSkeleton() {
  const m = useMessages().common;
  return (
    <div role="status" aria-live="polite" className="min-h-dvh lg:grid lg:grid-cols-[16rem_1fr]">
      <span className="sr-only">{m.loading}</span>
      <div aria-hidden className="hidden border-r bg-card p-4 lg:block">
        <Skeleton className="h-6 w-24" />
        <Skeleton className="mt-8 h-11 w-full" />
        <Skeleton className="mt-6 h-9 w-full" />
      </div>
      <div aria-hidden>
        <div className="flex h-14 items-center border-b px-4 lg:px-8">
          <Skeleton className="h-5 w-24 lg:hidden" />
        </div>
        <div className="px-4 py-8 lg:px-8 lg:py-10">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="mt-3 h-4 w-80 max-w-full" />
          <Skeleton className="mt-10 h-56 w-full" />
        </div>
      </div>
    </div>
  );
}

/** Loading state of one page inside the app shell: its header and a block of content. */
export function ContentSkeleton() {
  const m = useMessages().common;
  return (
    <div role="status" aria-live="polite">
      <span className="sr-only">{m.loading}</span>
      <div aria-hidden>
        <Skeleton className="h-8 w-48" />
        <Skeleton className="mt-3 h-4 w-80 max-w-full" />
        <Skeleton className="mt-10 h-56 w-full" />
      </div>
    </div>
  );
}
