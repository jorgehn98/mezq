import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { createContext, use, type ComponentProps } from 'react';
import { cn } from '~/lib/utils';

// Modal dialog on Base UI (DESIGN.md §8): focus is trapped and returned, Escape closes it, and the
// title and description name it for assistive technology. A dialog taller than the window scrolls
// inside itself, so its buttons are always within reach (200% zoom). The only other surface with a shadow.

const Busy = createContext(false);

/**
 * `busy` while the dialog waits for an answer it asked for: nothing closes it (Escape, a click
 * outside, Cancel), since closing would not take the request back and its answer would be lost.
 */
function Dialog({ busy = false, onOpenChange, ...props }: DialogPrimitive.Root.Props & { busy?: boolean }) {
  return (
    <Busy value={busy}>
      <DialogPrimitive.Root data-slot="dialog" onOpenChange={(open, details) => (busy && !open ? details.cancel() : onOpenChange?.(open, details))} {...props} />
    </Busy>
  );
}

function DialogContent({ className, children, ...props }: DialogPrimitive.Popup.Props) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Backdrop className="fixed inset-0 z-50 bg-scrim duration-100 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0" />
      <DialogPrimitive.Popup
        data-slot="dialog-content"
        className={cn(
          'fixed top-1/2 left-1/2 z-50 grid max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 gap-4 overflow-y-auto rounded-xl border bg-popover p-6 text-popover-foreground shadow-overlay duration-100 outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
          className,
        )}
        {...props}
      >
        {children}
      </DialogPrimitive.Popup>
    </DialogPrimitive.Portal>
  );
}

function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  return <DialogPrimitive.Title data-slot="dialog-title" className={cn('text-lg font-medium tracking-tight', className)} {...props} />;
}

function DialogDescription({ className, ...props }: DialogPrimitive.Description.Props) {
  return <DialogPrimitive.Description data-slot="dialog-description" className={cn('text-sm text-muted-foreground', className)} {...props} />;
}

function DialogFooter({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="dialog-footer" className={cn('mt-2 flex flex-wrap justify-end gap-2', className)} {...props} />;
}

function DialogClose(props: DialogPrimitive.Close.Props) {
  return <DialogPrimitive.Close disabled={use(Busy)} {...props} />;
}

export { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle };
