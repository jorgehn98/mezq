/**
 * The server's current instant, in UTC with millisecond precision (all a Date holds). Records that
 * carry a server timestamp take it from here, never from the browser; Postgres keeps microseconds,
 * so a value stamped here reads back unchanged, which hashes over it rely on.
 */
export function now(): Date {
  return new Date();
}
