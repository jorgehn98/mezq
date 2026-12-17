import { useMessages } from '~/i18n';

/** First focusable element on every page; targets the page's <main id="main">. */
export function SkipLink() {
  const m = useMessages().common;
  return (
    <a
      href="#main"
      className="sr-only rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50"
    >
      {m.skipToContent}
    </a>
  );
}
