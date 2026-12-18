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