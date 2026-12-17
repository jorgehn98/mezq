import { StatusPage } from '~/components/status-page';
import { useMessages } from '~/i18n';

/*
 * Any path no other route matches. As a route of its own it hydrates like the others: the SPA
 * fallback's skeleton first, then this page. Left to the root error boundary, the 404 rendered
 * during hydration and did not match the fallback's HTML (React error #418, carried over from E0).
 */
export default function NotFound() {
  const m = useMessages().errors;
  return <StatusPage code="404" title={m.notFoundTitle} text={m.notFoundText} />;
}
