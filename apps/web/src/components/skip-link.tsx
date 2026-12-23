import { useMessages } from '~/i18n';

/**
 * First focusable element on every page; moves focus to the page's <main id="main">. It does not
 * change the address: a fragment there would be a navigation (and the history) for the router.
 */
export function SkipLink() {
  const m = useMessages().common;
  return (
    <a
      href="#main"
      onClick={(event) => {
        const main = document.getElementById('main');
        if (!main) return;
        event.preventDefault();
        main.focus();
        main.scrollIntoView();
      }}
      className="sr-only rounded-md bg-primary text-sm font-medium text-primary-foreground focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:px-4 focus:py-2"
    >
      {m.skipToContent}
    </a>
  );
}
