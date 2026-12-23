/**
 * A refused or failed AI call. `code` is safe to log and to store in a job row; `callId` names the
 * ai.calls row of the last attempt, when one was written. The message carries codes only, never a
 * prompt, an output or an answer from OpenRouter.
 */
export class AiError extends Error {
  readonly code:
    /** The month's budget cannot cover the worst case of this call; nothing was sent (AI-D4). */
    | 'budget_exhausted'
    /** The organization is suspended: nothing was sent, nor will be until it is active again (AI-D4). */
    | 'organization_suspended'
    /** OpenRouter answered from a provider, model or region the profile does not accept, or the route could not be verified; the result was discarded (AI-D2). */
    | 'rejected_route'
    /** A completion failed after it was sent: it may have run and been charged (AI-D5). */
    | 'outcome_unknown'
    /** Every attempt failed before reaching a provider (rate limit, connection), or embeddings ran out of attempts. */
    | 'unavailable'
    /** OpenRouter refused the request (4xx other than 429): no route, no credit, a bad parameter. */
    | 'refused'
    /** The answer came from an accepted route but does not have the expected shape. */
    | 'invalid_output'
    /** The profile registered under this id has another hash: profiles change under a new id (AI-D1). */
    | 'profile_mismatch'
    /** The attempt's row could not be settled: its outcome is not recorded and its reservation stays counted (AI-D3). */
    | 'record_failed'
    | 'invalid_request';
  readonly callId: string | null;
  constructor(code: AiError['code'], detail: string, callId: string | null = null) {
    super(`${code}: ${detail}`);
    this.name = 'AiError';
    this.code = code;
    this.callId = callId;
  }
}