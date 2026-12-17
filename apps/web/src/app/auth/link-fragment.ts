import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { fragment } from './flow.ts';

/**
 * The parameters of a mailed link's fragment (`#token=…`), kept in this page's memory while the
 * address bar and the history drop them. A link opened again in the same tab only changes the
 * fragment, without reloading, so a newer fragment replaces the one held.
 */
export function useLinkFragment(): URLSearchParams | undefined {
  const location = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useState(() => (location.hash ? fragment(location.hash) : undefined));
  if (location.hash && fragment(location.hash).toString() !== params?.toString()) setParams(fragment(location.hash));
  useEffect(() => {
    if (location.hash) void navigate(location.pathname, { replace: true, state: location.state as unknown });
  }, [location, navigate]);
  return params;
}
