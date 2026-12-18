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