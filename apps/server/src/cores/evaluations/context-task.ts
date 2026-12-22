import { isolatedTask } from '../../kernel/isolate.ts';
import { createPseudonymizer } from '../ai/index.ts';
import { buildContext, type ContextInput, type ContextResult } from './context.ts';

// buildContext in a worker thread of its own (context-isolated.ts): the entry point of runIsolated.
// The pseudonymizer cannot cross to it, so it is built here from the terms.

export type ContextTaskInput = Omit<ContextInput, 'pseudonymizer'> & { terms: readonly string[] };

isolatedTask<ContextTaskInput, ContextResult>(({ terms, ...input }) => buildContext({ ...input, pseudonymizer: createPseudonymizer(terms) }));
