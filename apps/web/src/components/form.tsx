import { useEffect, useRef, type ComponentProps } from 'react';

/**
 * Every form that sends a request, in a page or in a dialog. While it is on its way (`pending`) all
 * its controls are locked: what is on screen is what was sent, and nothing typed meanwhile is lost.
 * Locking a control takes the focus from it: a dialog holds it meanwhile, so it never lands on the page
 * behind, and once the answer comes, if nothing else took it, it goes back to where it was.
 */
export function Form({ pending = false, children, ...props }: ComponentProps<'form'> & { pending?: boolean }) {
  const controls = useRef<HTMLFieldSetElement>(null);
  const last = useRef<HTMLElement>(null);
  const locked = useRef(false);
  useEffect(() => {
    if (!locked.current && pending) controls.current?.closest<HTMLElement>('[role="dialog"]')?.focus();
    if (locked.current && !pending) {
      const at = document.activeElement;
      // Nowhere, or on what holds the form (a dialog keeps the focus inside itself); never from behind a dialog.
      if ((!at || at.contains(controls.current)) && !controls.current?.closest('[aria-hidden="true"], [inert]')) last.current?.focus();
    }
    locked.current = pending;
  }, [pending]);
  return (
    <form noValidate {...props}>
      <fieldset
        ref={controls}
        disabled={pending}
        className="contents"
        onFocus={(event) => {
          last.current = event.target;
        }}
      >
        {children}
      </fieldset>
    </form>
  );
}
