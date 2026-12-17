import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

/** What is missing, why, and (optionally) the next step. Used when a list has nothing to show. */
export function EmptyState({ icon: Icon, title, text, action }: { icon: LucideIcon; title: string; text: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center rounded-lg border border-dashed px-6 py-16 text-center">
      <span className="flex size-11 items-center justify-center rounded-md border bg-card text-muted-foreground">
        <Icon aria-hidden className="size-5" />
      </span>
      <h2 className="mt-5 text-lg font-medium">{title}</h2>
      <p className="mt-2 max-w-md text-sm text-muted-foreground">{text}</p>
      {action && <div className="mt-6">{action}</div>}
    </div>
  );
}
