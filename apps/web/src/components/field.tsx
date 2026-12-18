import { useId, type ReactNode } from 'react';

export interface ControlProps {
  id: string;
  'aria-invalid'?: true;
  'aria-describedby'?: string;
}

/**
 * A labelled form control with its hint and inline error (DESIGN.md §9): the error is text in
 * `danger` next to the control, tied to it with aria-describedby.
 */
export function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: (control: ControlProps) => ReactNode }) {
  const id = useId();
  const described = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ');
  return (
    // content-start: in a row with a taller neighbour, the label and control stay together at the top.
    <div className="grid content-start gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      {children({ id, ...(error ? { 'aria-invalid': true as const } : {}), ...(described ? { 'aria-describedby': described } : {}) })}
      {hint && (
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * A form-level message: an error (announced at once) or a neutral notice. `live={false}` for a notice
 * that stays on screen while a page announces its changes elsewhere (one live region per view).
 */
export function FormMessage({ tone, live = true, children }: { tone: 'error' | 'info' | 'success'; live?: boolean; children: ReactNode }) {
  const styles = {
    error: 'border-danger-border bg-danger-surface text-danger',
    info: 'border-info-border bg-info-surface text-info',
    success: 'border-success-border bg-success-surface text-success',
  }[tone];
  return (
    <p role={live ? (tone === 'error' ? 'alert' : 'status') : undefined} className={`rounded-md border px-3 py-2 text-sm ${styles}`}>
      {children}
    </p>
  );
}

/**
 * After a submit with errors, moves focus to the first invalid control of `form` (DESIGN.md §11),
 * once React has marked it with aria-invalid; a group of controls whose error is its own (a list too
 * long) carries data-invalid and is focusable.
 */
export function focusFirstInvalid(form: HTMLFormElement | null): void {
  requestAnimationFrame(() => form?.querySelector<HTMLElement>('[aria-invalid="true"], [data-invalid="true"]')?.focus());
}
