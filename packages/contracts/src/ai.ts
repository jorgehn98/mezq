import { z } from 'zod';
import { reasonText } from './auth.ts';

// The AI budget as the operator console and the organization's administration see it (AI-D4,
// docs/decisions/ai.md). Money travels as whole micro-USD; amounts typed by a person, as decimal text.

/** US dollars typed by a person: up to 999 999.99, at most two decimals. */
export const usdAmount = z.string().trim().regex(/^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,2})?$/);

/** Whole micro-USD of an amount usdAmount accepts, computed on the digits so no float rounds it. */
export function microUsdOf(amount: string): number {
  const [whole = '0', fraction = ''] = amount.trim().split('.');
  return Number(whole) * 1_000_000 + Number(fraction.padEnd(6, '0'));
}

/** The operator sets an organization's monthly limit; the reason goes to its audit trail. */
export const budgetChangeRequest = z.strictObject({ monthlyLimitUsd: usdAmount, reason: reasonText });
export type BudgetChangeRequest = z.infer<typeof budgetChangeRequest>;

/**
 * The current calendar month (UTC, `YYYY-MM`) of an organization's AI budget: its limit (null when it
 * has none, which refuses every call) and what the month has used, counting reservations in flight.
 */
export type AiBudgetView = { month: string; limitMicroUsd: number | null; usedMicroUsd: number };

// ----- The organization's terms to pseudonymize (AI-D8): its administration reads and replaces them -----

/**
 * The whole new list, with a reason and the fingerprint of the list it was made on (`sha256` of the
 * read): another change in between answers 409 `terms_changed`. The server judges each term (length,
 * control characters, marker, duplicates).
 */
export const pseudonymTermsRequest = z.strictObject({ terms: z.array(z.string().max(1000)).max(500), reason: reasonText, expectedSha256: z.string().regex(/^[0-9a-f]{64}$/) });
export type PseudonymTermsRequest = z.infer<typeof pseudonymTermsRequest>;

/** The list and its fingerprint (SHA-256 of its canonical form), which a change sends back as its precondition. */
export type PseudonymTermsView = { terms: string[]; sha256: string };

/** Why a term of the new list is refused, by its 0-based position in the list as sent. */
export type PseudonymTermIssueView = { index: number; code: 'too_short' | 'too_long' | 'untrimmed' | 'control' | 'marker' | 'duplicate' | 'too_many' };

/**
 * A refused change of the list (422): terms the server does not take (`invalid_terms`, with each
 * issue), or a reason that names a term (`reason_contains_term`, with the 1-based position of the
 * term in the new list as sent or in the previous one as read). Never the term itself.
 */
export type PseudonymTermsError =
  | { error: 'invalid_terms'; issues: PseudonymTermIssueView[] }
  | { error: 'reason_contains_term'; list: 'new' | 'previous'; position: number }
  /** 409: the list changed since it was read; nothing was written. */
  | { error: 'terms_changed' };
