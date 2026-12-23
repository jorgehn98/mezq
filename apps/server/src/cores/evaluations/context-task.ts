import { isolatedTask } from '../../kernel/isolate.ts';
import { createPseudonymizer } from '../ai/index.ts';
import { buildContext, planContext, type ContextInput, type ContextResult, type PlanInput, type PlanResult } from './context.ts';

// planContext and buildContext in a child process (context-isolated.ts): the entry point of
// runInProcess. The pseudonymizer cannot cross to it, so it is built here from the terms.

type WithTerms<T> = Omit<T, 'pseudonymizer'> & { terms: readonly string[] };
export type PlanTaskInput = WithTerms<PlanInput>;
export type BuildTaskInput = WithTerms<ContextInput>;

isolatedTask<{ plan: PlanTaskInput } | { build: BuildTaskInput }, PlanResult | ContextResult>((task) => {
  const { terms, ...input } = 'plan' in task ? task.plan : task.build;
  const pseudonymizer = createPseudonymizer(terms);
  return 'build' in task ? buildContext({ ...(input as Omit<ContextInput, 'pseudonymizer'>), pseudonymizer }) : planContext({ ...input, pseudonymizer });
});
