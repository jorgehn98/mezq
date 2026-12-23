import { readdirSync, readFileSync } from 'node:fs';
import { AUDIT_ACTOR_ROLES } from '@mezq/contracts/orgs';
import { describe, expect, it } from 'vitest';
import { LOCALES } from '@mezq/contracts';
import { messagesFor } from './index.ts';

/** Every action the cores audit on an organization's stream: the corpus' go to the platform's, which this viewer never reads. Read as text: the web imports nothing of the server. */
function auditedActions(): string[] {
  const cores = new URL('../../../server/src/cores/', import.meta.url);
  const sources = readdirSync(cores, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts') && !/(\.test|testing)\.ts$|testing\//.test(f));
  const actions = sources.flatMap((f) => [...readFileSync(new URL(f, cores), 'utf8').matchAll(/defineAction\(\s*'([^']+)'/g)].map((m) => m[1] as string));
  return [...new Set(actions)].filter((action) => !action.startsWith('corpus.')).sort();
}

describe('the catalogs', () => {
  it.each(LOCALES)('name every action the audit viewer lists and filters by (%s)', (locale) => {
    const audited = auditedActions();
    expect(audited).toContain('documents.version.downloaded');
    expect(audited.filter((action) => !(action in messagesFor(locale).app.audit.actions))).toEqual([]);
  });

  it.each(LOCALES)('name every role an audit actor can act in (%s)', (locale) => {
    expect(Object.keys(messagesFor(locale).app.audit.actorRoles).sort()).toEqual([...AUDIT_ACTOR_ROLES].sort());
  });
});
