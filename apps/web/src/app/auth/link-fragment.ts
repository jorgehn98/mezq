import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { fragment } from './flow.ts';

/*
 * The tokens of mailed links (`/app/enroll#token=…`, `/app/invite#token=…`, `/app/recover#token=…`)
 * live in this page's memory only: never in the address bar, the history or its state. A link that
 * has to wait for a sign-in is held here, by path, until the page that uses it opens again.
 */
const held = new Map<string, URLSearchParams>();

/** Keeps a link's parameters for `path` across a sign-in in this tab. */
export function holdLink(path: string, params: URLSearchParams): void {
  held.set(path, params);
}

/** Forgets the link held for `path` once it has been used. */
export function releaseLink(path: string): void {
  held.delete(path);
}

/** Whether a fragment is a mailed link's: other fragments (`#main` of the skip link) are not touched. */
export const isLinkFragment = (hash: string) => fragment(hash).has('token');

/**
 * The parameters of the mailed link this page was opened with, or of the one held for it. A link
 * opened again in the same tab only changes the fragment, without reloading, so a newer one
 * replaces it. The address bar drops the link's fragment as soon as it has been read, and `forget`
 * drops a token once it has been spent.
 */
export function useLinkFragment(): { params: URLSearchParams | undefined; version: number; forget: () => void } {
  const location = useLocation();
  const { hash, pathname, search } = location;
  const state = location.state as unknown;
  const navigate = useNavigate();
  const isLink = isLinkFragment(hash);
  // `version` counts the links this page has read; forgetting a spent token keeps it.
  const [link, setLink] = useState(() => ({ params: isLink ? fragment(hash) : held.get(pathname), version: 0 }));
  if (isLink && fragment(hash).toString() !== link.params?.toString()) setLink({ params: fragment(hash), version: link.version + 1 });
  // Depends on values, not on a parameters object rebuilt at every render: one navigation per link.
  useEffect(() => {
    if (isLink) void navigate(`${pathname}${search}`, { replace: true, state });
  }, [isLink, pathname, search, state, navigate]);
  return { ...link, forget: () => setLink((current) => ({ params: undefined, version: current.version })) };
}
