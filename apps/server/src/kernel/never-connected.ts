/** Codes of the errors undici raises before any byte of the request is written. */
const CONNECT_ERRORS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

const failedConnecting = (error: unknown) => (error as { syscall?: unknown } | null)?.syscall === 'connect';

/**
 * Whether a failed `fetch` never opened its connection, so nothing of the request left: undici's codes
 * above, or an error of the connect syscall. A host with several addresses fails with an AggregateError
 * of one error per address and a code of its own (ETIMEDOUT), which alone could also be an open
 * connection's: every one of its errors must be the connect's. For whoever must not repeat what may have
 * been taken (AI-D5, IDN-D8).
 */
export function neverConnected(error: unknown): boolean {
  const cause = (error as { cause?: unknown } | null)?.cause;
  // Asked first: its own code says nothing of the errors inside.
  if (cause instanceof AggregateError) return cause.errors.length > 0 && cause.errors.every(failedConnecting);
  const code = (cause as { code?: unknown } | null | undefined)?.code;
  return (typeof code === 'string' && CONNECT_ERRORS.has(code)) || failedConnecting(cause);
}
