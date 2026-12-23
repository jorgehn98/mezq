// The AI core's channels (decision 0006, docs/decisions/ai.md). Other cores and the composition
// layer import from here only.
export {
  abandonDispatched,
  assertSeesEveryOrganization,
  DEFAULT_ORG_BUDGET_USD,
  defaultBudgetFromEnv,
  monthlyBudget,
  organizationBudgets,
  platformBudget,
  requestCalls,
  setMonthlyBudget,
  staleReservations,
  type BudgetChange,
  type OrganizationBudgets,
  type PlatformBudget,
  type RequestCall,
  type StaleReservation,
} from './calls.ts';
export { maxReservationMicroUsd } from './cost.ts';
export { AiError } from './errors.ts';
export {
  createAi,
  GATEWAY_DEFAULTS,
  MAX_EMBED_BATCH,
  type Ai,
  type AiOptions,
  type CompleteRequest,
  type Completion,
  type EmbedRequest,
  type Embedding,
  type Message,
} from './gateway.ts';
export { guardrailDrift, keyAssigned, loadGuardrailSpec, type GuardrailSpec } from './guardrail.ts';
export { OPENROUTER_BASE_URL, type Fetch } from './openrouter.ts';
export { PROFILES, profileHash, type CompletionProfileId, type EmbeddingProfileId, type Profile, type ProfileId } from './profiles.ts';
export {
  createPseudonymizer,
  forwardSequence,
  identityPseudonymizer,
  PSEUDONYM_LIMITS,
  PSEUDONYM_SCHEME_VERSION,
  pseudonymTermsSha256,
  validatePseudonymTerms,
  type Protector,
  type PseudonymTermIssue,
  type Restorer,
  type TermPseudonymizer,
} from './pseudonymize.ts';
export { foldedString, foldText } from './fold.ts';
export { organizationPseudonymTerms, InvalidPseudonymTerms, pseudonymTerms, setPseudonymTerms, type OrganizationPseudonymTerms, type PseudonymTermsChange } from './terms.ts';
