import type { ComponentProps } from 'react';
import { cn } from '~/lib/utils';

// Native text controls with the design tokens (DESIGN.md §8): the border uses `input` (≥3:1 with
// the canvas) and focus draws the 2 px ring (an outline under forced colours, which drop shadows).
// An invalid control is marked with aria-invalid.
const control =
  'w-full min-w-0 rounded-md border border-input bg-card px-3 text-sm text-foreground transition-colors placeholder:text-muted-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive';

function Input({ className, ...props }: ComponentProps<'input'>) {
  return <input data-slot="input" className={cn(control, 'h-9 py-1', className)} {...props} />;
}

function NativeSelect({ className, ...props }: ComponentProps<'select'>) {
  return <select data-slot="native-select" className={cn(control, 'h-9 py-1 pr-8', className)} {...props} />;
}

/** Several lines of text (a case's descriptions and justifications); grows by hand, never shrinks below three lines. */
function Textarea({ className, ...props }: ComponentProps<'textarea'>) {
  return <textarea data-slot="textarea" className={cn(control, 'min-h-[5.5rem] resize-y py-2 leading-relaxed', className)} rows={3} {...props} />;
}

export { Input, NativeSelect, Textarea };
