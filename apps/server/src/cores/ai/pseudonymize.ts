/**
 * Replaces the terms an organization or a case marks as sensitive with markers before a prompt
 * leaves Mezq, and puts them back in the answer (decision 0006). `complete()` applies `forward` to
 * every message and `reverse` to the raw answer before parsing it. The term lists arrive with E4;
 * until then the identity is the only implementation.
 */
export interface Pseudonymizer {
  forward(text: string): string;
  reverse(text: string): string;
}

export const identityPseudonymizer: Pseudonymizer = {
  forward: (text) => text,
  reverse: (text) => text,
};